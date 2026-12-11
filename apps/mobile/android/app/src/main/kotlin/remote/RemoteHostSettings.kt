package dev.wingmate.mobile.remote

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.text.TextUtils
import android.transition.ChangeBounds
import android.transition.Fade
import android.transition.TransitionManager
import android.transition.TransitionSet
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.animation.DecelerateInterpolator
import android.webkit.CookieManager
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import dev.wingmate.mobile.MainActivity
import dev.wingmate.mobile.OPEN_HOST_SELECTION
import dev.wingmate.mobile.R
import dev.wingmate.mobile.i18n.ConnectionStrings
import dev.wingmate.mobile.settings.AppPreferences
import dev.wingmate.mobile.settings.SettingsUi
import dev.wingmate.mobile.theme.ConnectionUi
import dev.wingmate.mobile.theme.dp
import java.util.concurrent.Executors

internal class RemoteHostSettings(
    private val activity: AppCompatActivity,
    private val flow: ConnectionFlow,
    currentOrigin: String?,
    private val localCurrent: Boolean,
    private val hasLocalEngine: Boolean,
    private val ssh: SshWorkbench?,
    private val returnToWorkbench: () -> Unit,
) {
    private val current = currentOrigin.takeUnless { localCurrent || ssh != null }
    private val labels = ConnectionStrings(activity)
    private val preferences = AppPreferences(activity)
    private var content: LinearLayout? = null
    private var openLocal: (() -> Unit)? = null
    private lateinit var ui: SettingsUi
    private var health = emptyMap<String, Boolean>()
    private var routeReachability = emptyMap<String, Map<String, Boolean>>()
    private var notice: String? = null
    private var checking = false
    private var connectingKey: String? = null
    private var expandedKey: String? = null
    private var openInlineView: LinearLayout? = null
    private var restoreStatusSlot: (() -> Unit)? = null
    private var refreshHeaderSlot: FrameLayout? = null
    private var backupRoutesExpanded = false
    private var sshProfiles = emptyMap<String, SshProfile>()

    private var scanPanelVisible = false
    private var scanning = false
    private var scanThread: Thread? = null
    private var scanNotice: String? = null
    private val discoveredHosts = mutableListOf<Pair<DiscoveredHost, String>>()
    private val discoveredKeys = mutableSetOf<String>()
    private var lanSectionSlot: LinearLayout? = null
    private var lanResultsContainer: LinearLayout? = null
    private var lanStatusView: View? = null
    private var lanHeaderSlot: FrameLayout? = null
    private var lanScanRowTrailing: FrameLayout? = null

    private val isConnected: Boolean
        get() = localCurrent || current != null || ssh != null

    val currentName: String?
        get() =
            if (localCurrent) labels["localAgent.workbench"]
            else if (ssh != null)
                flow.store.entries().firstOrNull(::isCurrent)?.label
                    ?: ssh.connection.identity.name.ifBlank { ssh.connection.target.address }
            else
                current?.let { origin ->
                    flow.store.entries().firstOrNull { origin in it.origins }?.label
                        ?: originAuthority(origin)
                }

    val currentMethod: String?
        get() =
            if (ssh != null) labels["ssh.badge"]
            else
                current?.let { origin ->
                    val entry = flow.store.entries().firstOrNull(::isCurrent)
                    val kind =
                        entry?.let { hostRouteKind(it, origin) }
                            ?: if (origin.startsWith("https://")) "public" else "lan"
                    labels["route.$kind"]
                }

    fun routesChanged() {
        val activeEntry = flow.store.entries().firstOrNull(::isCurrent)
        if (activeEntry != null) {
            routeReachability = routeReachability - activeEntry.hostId
        }
        if (content == null) return
        if (expandedKey == null && connectingKey == null) render()
        refresh()
    }

    private fun routeLabel(kind: String, interfaceKind: String?): String {
        val base = labels["route.$kind"]
        if (kind != "lan") return base
        val nicKey =
            when (interfaceKind) {
                "wifi",
                "ethernet",
                "bridge",
                "bond",
                "vlan",
                "vpn",
                "virtual",
                "wsl",
                "hyper_v" -> "route.nic.$interfaceKind"
                else -> return base
            }
        return "$base · ${labels[nicKey]}"
    }

    private fun isCurrent(entry: SavedConnection): Boolean =
        if (localCurrent) false
        else if (ssh == null) current != null && current in entry.origins
        else ssh.connection.identity.id == entry.hostId

    private fun sshRoutes(entry: SavedConnection): List<SshProfile> =
        matchingSshRoutes(entry, sshProfiles)

    fun attach(ui: SettingsUi, parent: LinearLayout, openLocal: (() -> Unit)?) {
        stop()
        this.ui = ui
        this.openLocal = openLocal
        content =
            LinearLayout(activity)
                .apply { orientation = LinearLayout.VERTICAL }
                .also(parent::addView)
        render()
        refresh()
    }

    fun stop() {
        cancelLanScan(updateUi = false)
        content = null
        if (connectingKey != null || expandedKey != null) flow.cancelConnection()
        connectingKey = null
        expandedKey = null
        openInlineView = null
        restoreStatusSlot = null
        refreshHeaderSlot = null
        lanSectionSlot = null
        lanResultsContainer = null
        lanStatusView = null
        lanHeaderSlot = null
        lanScanRowTrailing = null
        openLocal = null
    }

    private fun fallbackActiveEntry(): SavedConnection? =
        if (current != null || ssh != null) {
            SavedConnection(
                current.orEmpty(),
                hostId = ssh?.connection?.identity?.id.orEmpty(),
                hostName = currentName.orEmpty(),
                sshProfiles = listOfNotNull(ssh?.profileId),
            )
        } else null

    private fun render() {
        val body = content ?: return
        val entries = flow.store.entries()
        sshProfiles = flow.ssh.profiles.entries().associateBy(SshProfile::id)
        val savedHosts =
            orderedSavedHosts(entries, sshProfiles, ::isCurrent).let { ordered ->
                if ((current != null || ssh != null) && ordered.none(::isCurrent)) {
                    listOfNotNull(fallbackActiveEntry()) + ordered
                } else ordered
            }
        if (connectingKey != null || expandedKey != null) flow.cancelConnection()
        connectingKey = null
        expandedKey = null
        openInlineView = null
        restoreStatusSlot = null
        refreshHeaderSlot = null
        lanSectionSlot = null
        lanResultsContainer = null
        lanStatusView = null
        lanHeaderSlot = null
        lanScanRowTrailing = null
        body.removeAllViews()

        with(ui) {
            notice?.let { message ->
                var noticeBanner: View? = null
                noticeBanner =
                    banner(message, labels["common.close"]) {
                        notice = null
                        val view = noticeBanner ?: return@banner
                        animateLocalChange(body, view, duration = 180)
                        body.removeView(view)
                    }
                body.addView(
                    noticeBanner,
                    LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = activity.dp(16) },
                )
            }

            if (isConnected) {
                renderActiveSection(body, entries.firstOrNull(::isCurrent) ?: fallbackActiveEntry())
            }

            val hasCheckableHosts = savedHosts.any { it.origins.isNotEmpty() } || current != null
            val refreshSlot =
                if (hasCheckableHosts) {
                    FrameLayout(activity).also { slot ->
                        refreshHeaderSlot = slot
                        updateRefreshHeader(slot)
                    }
                } else null
            body.section(labels["connection.recentConnections"], headerAction = refreshSlot) {
                val showLocalEntry = !localCurrent && openLocal != null
                if (showLocalEntry) {
                    val open = requireNotNull(openLocal)
                    addView(
                        row(
                            labels["localAgent.workbench"],
                            subtitle = labels["localAgent.running"],
                            icon = R.drawable.ic_settings_engine,
                            tone = SettingsUi.Tone.SUCCESS,
                            trailing = badge(labels["connection.available"], success, successFill),
                            showChevron = true,
                            action = open,
                        ),
                    )
                }
                savedHosts.forEach { addView(hostRow(it)) }
                if (savedHosts.isEmpty() && !showLocalEntry) {
                    addView(emptyHostsView())
                }
            }

            body.section(labels["connection.addHost"]) {
                val trailingSlot =
                    FrameLayout(activity).also { slot ->
                        lanScanRowTrailing = slot
                        updateLanRowTrailing(slot)
                    }
                addView(
                    row(
                        labels["connection.autoScan"],
                        icon = R.drawable.ic_settings_search,
                        tone = SettingsUi.Tone.GENERAL,
                        trailing = trailingSlot,
                        showChevron = false,
                        action = {
                            if (scanning) cancelLanScan(updateUi = true) else startLanScan()
                        },
                    ),
                )
                addView(
                    row(
                        labels["scan.scanQr"],
                        icon = R.drawable.ic_scan,
                        tone = SettingsUi.Tone.HOSTS,
                        action = {
                            notice = null
                            flow.scan(::showNotice)
                        },
                    ),
                )
                addView(
                    row(
                        labels["scan.enterAddress"],
                        icon = R.drawable.ic_link,
                        tone = SettingsUi.Tone.HELP,
                        action = {
                            notice = null
                            flow.scan(::showNotice, manual = true)
                        },
                    ),
                )
                addView(
                    row(
                        labels["ssh.title"],
                        icon = R.drawable.ic_terminal,
                        tone = SettingsUi.Tone.HOSTS,
                        action = {
                            notice = null
                            flow.ssh.open()
                        },
                    ),
                )
            }

            val lanSlot =
                LinearLayout(activity)
                    .apply { orientation = LinearLayout.VERTICAL }
                    .also {
                        lanSectionSlot = it
                        body.addView(it, LinearLayout.LayoutParams(-1, -2))
                    }
            if (scanPanelVisible) {
                mountLanDiscoverySection(lanSlot)
            }

            body.section(labels["settings.startup"]) {
                val title =
                    if (hasLocalEngine) "settings.autoConnectLocalFirst" else "settings.autoConnect"
                addView(
                    toggle(labels[title], preferences.autoConnect) { preferences.autoConnect = it },
                )
            }
        }
    }

    private fun renderActiveSection(body: LinearLayout, activeEntry: SavedConnection?) =
        with(ui) {
            body.section(labels["connection.currentConnection"], highlight = true) {
                val status = if (localCurrent) true else health[current]
                val connected = localCurrent || status != false
                val icon =
                    if (localCurrent) R.drawable.ic_settings_engine else R.drawable.ic_settings_host
                val activeTitle =
                    if (localCurrent) labels["localAgent.workbench"]
                    else activeEntry?.label ?: currentName.orEmpty()
                val activeSubtitle =
                    when {
                        localCurrent -> labels["localAgent.running"]
                        ssh != null -> "${labels["ssh.badge"]} · ${ssh.connection.target.address}"
                        current != null ->
                            listOfNotNull(
                                    currentMethod,
                                    originAuthority(current).ifBlank { current },
                                )
                                .joinToString(" · ")
                        else -> null
                    }
                val statusBadge =
                    if (connected) badge(labels["connection.connected"], success, successFill)
                    else badge(labels["connection.unavailable"], danger, dangerFill)

                val cardBody =
                    LinearLayout(activity).apply {
                        orientation = LinearLayout.VERTICAL
                        setPadding(
                            activity.dp(14),
                            activity.dp(10),
                            activity.dp(14),
                            activity.dp(12),
                        )
                    }
                val header =
                    LinearLayout(activity).apply {
                        orientation = LinearLayout.HORIZONTAL
                        gravity = Gravity.CENTER_VERTICAL
                        addView(
                            toneIcon(
                                icon,
                                if (connected) SettingsUi.Tone.SUCCESS else SettingsUi.Tone.HOSTS,
                                sizeDp = 36,
                                paddingDp = 8,
                            ),
                            LinearLayout.LayoutParams(activity.dp(36), activity.dp(36)).apply {
                                marginEnd = activity.dp(12)
                            },
                        )
                        addView(
                            LinearLayout(activity).apply {
                                orientation = LinearLayout.VERTICAL
                                addView(
                                    LinearLayout(activity).apply {
                                        orientation = LinearLayout.HORIZONTAL
                                        gravity = Gravity.CENTER_VERTICAL
                                        addView(
                                            text(activeTitle, 16f, primaryText, bold = true).apply {
                                                maxLines = 1
                                                ellipsize = TextUtils.TruncateAt.END
                                            },
                                            LinearLayout.LayoutParams(0, -2, 1f),
                                        )
                                        addView(
                                            statusBadge,
                                            LinearLayout.LayoutParams(-2, -2).apply {
                                                marginStart = activity.dp(8)
                                            },
                                        )
                                    },
                                )
                                if (activeSubtitle != null) {
                                    addView(
                                        text(activeSubtitle, 13f, secondary).apply {
                                            maxLines = 2
                                            ellipsize = TextUtils.TruncateAt.END
                                        },
                                        LinearLayout.LayoutParams(-1, -2).apply {
                                            topMargin = activity.dp(3)
                                        },
                                    )
                                }
                            },
                            LinearLayout.LayoutParams(0, -2, 1f),
                        )
                        if (!localCurrent && activeEntry != null) {
                            addView(
                                iconButton(
                                    R.drawable.ic_more,
                                    labels["connection.moreActions"],
                                    secondary,
                                    38,
                                ) {
                                    showHostSheet(activeEntry)
                                },
                                LinearLayout.LayoutParams(activity.dp(38), activity.dp(38)).apply {
                                    marginStart = activity.dp(4)
                                },
                            )
                        }
                    }
                cardBody.addView(header)

                val actionsRow =
                    LinearLayout(activity).apply {
                        orientation = LinearLayout.HORIZONTAL
                        addView(
                            compactButton(
                                labels["connection.returnWorkbench"],
                                primary = true,
                                action = returnToWorkbench,
                            ),
                            LinearLayout.LayoutParams(0, -2, 1f).apply {
                                marginEnd = activity.dp(8)
                            },
                        )
                        addView(
                            compactButton(
                                labels["connection.disconnect"],
                                primary = false,
                                action = ::disconnect,
                            ),
                            LinearLayout.LayoutParams(0, -2, 1f),
                        )
                    }
                cardBody.addView(
                    actionsRow,
                    LinearLayout.LayoutParams(-1, -2).apply { topMargin = activity.dp(12) },
                )
                if (!localCurrent && activeEntry != null) {
                    cardBody.setOnLongClickListener {
                        showHostSheet(activeEntry)
                        true
                    }
                }
                addView(cardBody)

                if (!localCurrent && activeEntry != null) {
                    val reachMap = routeReachability[activeEntry.hostId]
                    val hasAdvertisedBackups =
                        activeEntry.advertised.orEmpty().any { it.origin != current }
                    if (reachMap != null) {
                        val backupRoutes = hostBackupRoutes(activeEntry, current, reachMap)
                        if (backupRoutes.isNotEmpty()) {
                            addView(backupRoutesView(activeEntry, backupRoutes))
                        }
                    } else if (hasAdvertisedBackups) {
                        addView(probingBackupRoutesView())
                    }
                }
            }
        }

    private fun probingBackupRoutesView(): View =
        with(ui) {
            LinearLayout(activity).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                setPadding(activity.dp(14), activity.dp(10), activity.dp(14), activity.dp(12))
                addView(
                    spinner(14, actionInk),
                    LinearLayout.LayoutParams(activity.dp(14), activity.dp(14)).apply {
                        marginEnd = activity.dp(8)
                    },
                )
                addView(text(labels["route.probingRoutes"], 12.5f, tertiary))
            }
        }

    private fun backupRoutesView(entry: SavedConnection, backupRoutes: List<WebRoute>): View =
        with(ui) {
            val hasDeviceKey = flow.store.hasDeviceKey(entry.hostId)
            val container =
                LinearLayout(activity).apply {
                    orientation = LinearLayout.VERTICAL
                    setPadding(activity.dp(14), activity.dp(10), activity.dp(14), activity.dp(8))
                }
            container.addView(
                text(
                    labels["connection.backupRoutes"].format(backupRoutes.size),
                    12f,
                    secondary,
                    bold = true,
                ),
                LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = activity.dp(6) },
            )
            fun backupRouteRow(route: WebRoute): View {
                val canSwitch = hasDeviceKey || route.origin in entry.origins
                return LinearLayout(activity).apply {
                    orientation = LinearLayout.HORIZONTAL
                    gravity = Gravity.CENTER_VERTICAL
                    setPadding(0, activity.dp(6), 0, activity.dp(6))
                    addView(
                        LinearLayout(activity).apply {
                            orientation = LinearLayout.VERTICAL
                            addView(
                                text(
                                    routeLabel(route.kind, route.interfaceKind),
                                    14f,
                                    primaryText,
                                ),
                            )
                            addView(
                                text(
                                        originAuthority(route.origin).ifBlank { route.origin },
                                        12.5f,
                                        secondary,
                                    )
                                    .apply {
                                        maxLines = 1
                                        ellipsize = TextUtils.TruncateAt.END
                                    },
                                LinearLayout.LayoutParams(-1, -2).apply {
                                    topMargin = activity.dp(2)
                                },
                            )
                        },
                        LinearLayout.LayoutParams(0, -2, 1f).apply { marginEnd = activity.dp(8) },
                    )
                    addView(
                        compactButton(
                            labels[if (canSwitch) "route.switch" else "route.pair"],
                            primary = canSwitch,
                        ) {
                            chooseRoute(entry.hostId, route, pairAsBackup = !canSwitch)
                        },
                    )
                }
            }

            val collapsible = backupRoutes.size > 2
            if (!collapsible) {
                backupRoutes.forEach { container.addView(backupRouteRow(it)) }
            } else {
                container.addView(backupRouteRow(backupRoutes.first()))
                val extraContainer =
                    LinearLayout(activity).apply {
                        orientation = LinearLayout.VERTICAL
                        visibility = if (backupRoutesExpanded) View.VISIBLE else View.GONE
                        backupRoutes.drop(1).forEach { addView(backupRouteRow(it)) }
                    }
                container.addView(extraContainer)

                val toggleText =
                    text(
                        if (backupRoutesExpanded) labels["connection.collapseRoutes"]
                        else labels["connection.showAllRoutes"].format(backupRoutes.size - 1),
                        13f,
                        actionInk,
                        bold = true,
                    )
                val chevron =
                    ImageView(activity).apply {
                        setImageResource(R.drawable.ic_chevron_down)
                        setColorFilter(actionInk)
                        rotation = if (backupRoutesExpanded) 180f else 0f
                        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
                    }
                val toggleRow =
                    LinearLayout(activity).apply {
                        orientation = LinearLayout.HORIZONTAL
                        gravity = Gravity.CENTER_VERTICAL
                        setPadding(0, activity.dp(6), 0, activity.dp(4))
                        addView(toggleText, LinearLayout.LayoutParams(-2, -2))
                        addView(
                            chevron,
                            LinearLayout.LayoutParams(activity.dp(16), activity.dp(16)).apply {
                                marginStart = activity.dp(4)
                            },
                        )
                        setOnClickListener {
                            backupRoutesExpanded = !backupRoutesExpanded
                            content?.let { list -> animateLocalChange(list, extraContainer) }
                            extraContainer.visibility =
                                if (backupRoutesExpanded) View.VISIBLE else View.GONE
                            toggleText.text =
                                if (backupRoutesExpanded) labels["connection.collapseRoutes"]
                                else
                                    labels["connection.showAllRoutes"].format(backupRoutes.size - 1)
                            chevron
                                .animate()
                                .rotation(if (backupRoutesExpanded) 180f else 0f)
                                .setDuration(200)
                                .start()
                        }
                    }
                container.addView(toggleRow)
            }
            container
        }

    private fun emptyHostsView(): View =
        with(ui) {
            LinearLayout(activity).apply {
                orientation = LinearLayout.VERTICAL
                setPadding(activity.dp(16), activity.dp(18), activity.dp(16), activity.dp(18))
                addView(text(labels["connection.noHistory"], 14.5f, secondary, bold = true))
                addView(
                    text(labels["connection.noHistoryHint"], 13f, tertiary),
                    LinearLayout.LayoutParams(-1, -2).apply { topMargin = activity.dp(4) },
                )
            }
        }

    private fun hostRow(entry: SavedConnection): View =
        with(ui) {
            val active = isCurrent(entry)
            val routes = sshRoutes(entry)
            val endpoint =
                primaryHostEndpoint(
                    entry,
                    routes,
                    current.takeIf { active },
                    ssh?.connection?.target?.address.takeIf { active },
                    reachable = routeReachability[entry.hostId],
                )
            val subtitle = endpoint?.let { info ->
                val base = "${labels[info.transportKey]} · ${info.address}"
                if (info.routeCount > 1) {
                    "$base · ${labels["connection.routeCount"].format(info.routeCount)}"
                } else base
            }

            val wrapper = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
            val details = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
            val statusSlot = FrameLayout(activity)

            fun bindStatus() {
                statusSlot.removeAllViews()
                if (connectingKey == entry.key) {
                    statusSlot.addView(spinner(16, actionInk))
                    return
                }
                val status = health[if (active) current else entry.key]
                val statusView =
                    when {
                        active && status == false ->
                            badge(labels["connection.unavailable"], danger, dangerFill)
                        active -> badge(labels["connection.currentBadge"], success, successFill)
                        entry.origins.isNotEmpty() ->
                            when (status) {
                                true -> badge(labels["connection.available"], success, successFill)
                                false -> text(labels["connection.unavailable"], 12.5f, danger)
                                null -> text(labels["connection.checking"], 12.5f, tertiary)
                            }
                        else -> badge(labels["ssh.badge"], secondary, neutralPillFill)
                    }
                statusSlot.addView(statusView)
            }
            bindStatus()

            val trailing =
                LinearLayout(activity).apply {
                    orientation = LinearLayout.HORIZONTAL
                    gravity = Gravity.CENTER_VERTICAL
                    addView(statusSlot)
                    addView(
                        iconButton(
                            R.drawable.ic_more,
                            labels["connection.moreActions"],
                            secondary,
                            36,
                        ) {
                            showHostSheet(entry, details)
                        },
                        LinearLayout.LayoutParams(activity.dp(36), activity.dp(36)).apply {
                            marginStart = activity.dp(4)
                        },
                    )
                }

            val row =
                row(
                        entry.label,
                        subtitle = subtitle,
                        icon = R.drawable.ic_settings_host,
                        tone = if (active) SettingsUi.Tone.SUCCESS else SettingsUi.Tone.HOSTS,
                        trailing = trailing,
                        showChevron = false,
                        action =
                            if (active) ({ showHostSheet(entry, details) })
                            else ({ select(entry, details, ::bindStatus) }),
                    )
                    .apply {
                        setOnLongClickListener {
                            showHostSheet(entry, details)
                            true
                        }
                        ViewCompat.setTooltipText(this, labels["connection.editHint"])
                    }
            wrapper.addView(row)
            wrapper.addView(details)
            wrapper
        }

    private fun animateLocalChange(root: ViewGroup, target: View? = null, duration: Long = 200) {
        TransitionManager.endTransitions(root)
        TransitionManager.beginDelayedTransition(
            root,
            TransitionSet().apply {
                ordering = TransitionSet.ORDERING_TOGETHER
                this.duration = duration
                interpolator = DecelerateInterpolator()
                addTransition(ChangeBounds())
                if (target != null) addTransition(Fade().addTarget(target))
            },
        )
    }

    private fun mountLanDiscoverySection(slot: LinearLayout) =
        with(ui) {
            slot.removeAllViews()
            lanStatusView = null
            val headerSlot =
                FrameLayout(activity).also { header ->
                    lanHeaderSlot = header
                    updateLanHeader(header)
                }
            slot.section(labels["connection.lanHosts"], headerAction = headerSlot) {
                val container =
                    LinearLayout(activity).apply {
                        orientation = LinearLayout.VERTICAL
                        dividerDrawable =
                            GradientDrawable().apply {
                                setColor(divider)
                                setSize(0, 1)
                            }
                        dividerPadding = activity.dp(16)
                        showDividers = LinearLayout.SHOW_DIVIDER_MIDDLE
                    }
                lanResultsContainer = container
                addView(container)
                for ((host, name) in discoveredHosts) {
                    container.addView(discoveredHostRow(host, name))
                }
                syncLanStatusRow(container)
            }
        }

    private fun syncLanStatusRow(container: LinearLayout) =
        with(ui) {
            lanStatusView?.let(container::removeView)
            lanStatusView = null
            val statusRow =
                when {
                    discoveredHosts.isEmpty() ->
                        LinearLayout(activity).apply {
                            orientation = LinearLayout.HORIZONTAL
                            gravity = Gravity.CENTER_VERTICAL
                            setPadding(
                                activity.dp(14),
                                activity.dp(14),
                                activity.dp(14),
                                activity.dp(14),
                            )
                            if (scanning) {
                                addView(
                                    spinner(18, actionInk),
                                    LinearLayout.LayoutParams(activity.dp(18), activity.dp(18))
                                        .apply { marginEnd = activity.dp(10) },
                                )
                                addView(text(labels["connection.scanning"], 14f, secondary))
                            } else {
                                addView(
                                    text(
                                        scanNotice ?: labels["connection.noHosts"],
                                        13.5f,
                                        if (scanNotice != null) danger else secondary,
                                    ),
                                )
                            }
                        }
                    scanning ->
                        LinearLayout(activity).apply {
                            orientation = LinearLayout.HORIZONTAL
                            gravity = Gravity.CENTER_VERTICAL
                            setPadding(
                                activity.dp(14),
                                activity.dp(8),
                                activity.dp(14),
                                activity.dp(10),
                            )
                            addView(
                                spinner(14, actionInk),
                                LinearLayout.LayoutParams(activity.dp(14), activity.dp(14)).apply {
                                    marginEnd = activity.dp(8)
                                },
                            )
                            addView(text(labels["connection.scanning"], 12.5f, tertiary))
                        }
                    else -> null
                }
            if (statusRow != null) {
                lanStatusView = statusRow
                container.addView(statusRow)
            }
        }

    private fun appendDiscoveredHost(host: DiscoveredHost, name: String) {
        val container = lanResultsContainer ?: return
        val status = lanStatusView
        val row = discoveredHostRow(host, name)
        content?.let { list -> animateLocalChange(list, row, duration = 180) }
        if (status != null) {
            val index = container.indexOfChild(status)
            if (index >= 0) container.addView(row, index) else container.addView(row)
        } else {
            container.addView(row)
        }
        syncLanStatusRow(container)
    }

    private fun discoveredHostRow(host: DiscoveredHost, name: String): View =
        with(ui) {
            val address = originAuthority(host.origin).ifBlank { host.origin }
            val authBadge =
                when {
                    host.paired -> badge(labels["connection.lanPaired"], success, successFill)
                    host.identity.password ->
                        badge(labels["connection.lanPasswordAuth"], actionInk, actionFill)
                    else -> badge(labels["connection.lanPairAuth"], secondary, neutralPillFill)
                }
            val wrapper = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
            val details = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
            val statusSlot = FrameLayout(activity)
            val rowKey = "lan:${host.key}"

            fun bindStatus() {
                statusSlot.removeAllViews()
                statusSlot.addView(
                    if (connectingKey == rowKey) spinner(16, actionInk) else authBadge,
                )
            }
            bindStatus()

            wrapper.addView(
                row(
                    name.ifBlank { address },
                    subtitle = address,
                    icon = R.drawable.ic_settings_host,
                    tone = if (host.paired) SettingsUi.Tone.SUCCESS else SettingsUi.Tone.HOSTS,
                    trailing = statusSlot,
                    showChevron = true,
                    action = { selectDiscoveredHost(host, rowKey, details, ::bindStatus) },
                ),
            )
            wrapper.addView(details)
            wrapper
        }

    private fun selectDiscoveredHost(
        host: DiscoveredHost,
        rowKey: String,
        details: LinearLayout,
        bindStatus: () -> Unit,
    ) {
        if (connectingKey == rowKey) return
        val list = content ?: return
        val wasExpanded = expandedKey == rowKey
        clearInlineSelection()
        if (wasExpanded) {
            expandedKey = null
            return
        }
        expandedKey = null
        connectingKey = rowKey
        restoreStatusSlot = bindStatus
        bindStatus()
        flow.select(host) { message, resolved ->
            if (connectingKey != rowKey || content !== list) return@select
            connectingKey = null
            restoreStatusSlot = null
            bindStatus()
            showInlineAuth(list, details, rowKey, message, resolved)
        }
    }

    private fun startLanScan() {
        cancelLanScan(updateUi = false)
        if (expandedKey?.startsWith("lan:") == true || connectingKey?.startsWith("lan:") == true) {
            clearInlineSelection()
            expandedKey = null
        }
        notice = null
        scanPanelVisible = true
        scanning = true
        scanNotice = null
        discoveredHosts.clear()
        discoveredKeys.clear()
        val body = content
        val slot = lanSectionSlot
        if (body != null && slot != null) {
            animateLocalChange(body, slot, duration = 200)
            mountLanDiscoverySection(slot)
            lanScanRowTrailing?.let(::updateLanRowTrailing)
        } else {
            render()
        }
        val worker = Thread {
            val self = Thread.currentThread()
            val history = flow.store.entries()
            val saved = history.associateBy { it.key }
            fun label(host: DiscoveredHost) =
                host to (saved[host.key]?.name?.takeIf { it.isNotBlank() } ?: host.identity.name)
            val result = runCatching {
                discoverConnections(activity, history, historyOnly = false) { host ->
                    val item = label(host)
                    activity.runOnUiThread {
                        if (scanThread !== self || content == null) return@runOnUiThread
                        if (discoveredKeys.add(host.key)) {
                            discoveredHosts.add(item)
                            appendDiscoveredHost(item.first, item.second)
                        }
                    }
                }
            }
            activity.runOnUiThread {
                if (scanThread !== self || content == null) return@runOnUiThread
                scanThread = null
                scanning = false
                if (discoveredHosts.isEmpty()) {
                    scanNotice =
                        when {
                            result.exceptionOrNull() is NoLanNetwork ->
                                labels["connection.noNetwork"]
                            result.isFailure -> labels["connection.scanFailed"]
                            else -> null
                        }
                }
                lanHeaderSlot?.let(::updateLanHeader)
                lanScanRowTrailing?.let(::updateLanRowTrailing)
                lanResultsContainer?.let(::syncLanStatusRow)
            }
        }
        scanThread = worker
        worker.start()
    }

    private fun cancelLanScan(updateUi: Boolean) {
        val worker = scanThread
        scanThread = null
        scanning = false
        worker?.interrupt()
        if (!updateUi) return
        lanScanRowTrailing?.let(::updateLanRowTrailing)
        if (discoveredHosts.isEmpty()) {
            scanPanelVisible = false
            val body = content
            val slot = lanSectionSlot
            if (body != null && slot != null) {
                animateLocalChange(body, slot, duration = 180)
                slot.removeAllViews()
                lanResultsContainer = null
                lanStatusView = null
                lanHeaderSlot = null
            }
        } else {
            lanHeaderSlot?.let(::updateLanHeader)
            lanResultsContainer?.let(::syncLanStatusRow)
        }
    }

    private fun updateLanHeader(slot: FrameLayout) {
        slot.removeAllViews()
        slot.addView(
            ui.headerActionButton(
                labels[if (scanning) "connection.cancelSearch" else "connection.rescanLan"],
                icon = if (scanning) null else R.drawable.ic_refresh,
                loading = false,
            ) {
                if (scanning) cancelLanScan(updateUi = true) else startLanScan()
            },
        )
    }

    private fun updateLanRowTrailing(slot: FrameLayout) {
        slot.removeAllViews()
        if (scanning) {
            slot.addView(ui.spinner(16, ui.actionInk))
        } else {
            slot.addView(
                ImageView(activity).apply {
                    setImageResource(R.drawable.ic_settings_chevron)
                    setColorFilter(ui.tertiary)
                    importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
                },
                FrameLayout.LayoutParams(activity.dp(16), activity.dp(20)),
            )
        }
    }

    private fun updateRefreshHeader(slot: FrameLayout) {
        slot.removeAllViews()
        slot.addView(
            ui.headerActionButton(
                labels[if (checking) "connection.checking" else "connection.checkStatus"],
                icon = R.drawable.ic_refresh,
                loading = checking,
                action = ::refresh,
            ),
        )
    }

    private fun clearInlineSelection() {
        flow.cancelConnection()
        val restore = restoreStatusSlot
        connectingKey = null
        restoreStatusSlot = null
        restore?.invoke()
        val inline = openInlineView
        if (inline != null) {
            content?.let { list -> animateLocalChange(list, inline, duration = 180) }
            inline.removeAllViews()
            openInlineView = null
        }
    }

    private fun showInlineAuth(
        list: LinearLayout,
        details: LinearLayout,
        key: String,
        message: String?,
        host: DiscoveredHost?,
    ) {
        val view =
            when {
                message != null -> inlineErrorView(message)
                host == null -> null
                host.identity.password ->
                    lanPasswordView(activity, ConnectionUi(activity, ui.dark)) { password, onError
                        ->
                        flow.login(host, password, onError)
                    }
                host.isLan ->
                    lanPairingView(
                        activity,
                        ConnectionUi(activity, ui.dark),
                        submitCode = { code, onError ->
                            flow.login(host, code, onError, invite = true)
                        },
                        onScanQr = { showError -> flow.pairHost(host, false, showError) },
                        onEnterLink = { showError -> flow.pairHost(host, true, showError) },
                    )
                else -> null
            } ?: return
        animateLocalChange(list, details, duration = 180)
        expandedKey = key
        openInlineView = details
        details.addView(view)
    }

    private fun inlineErrorView(message: String): View =
        LinearLayout(activity).apply {
            setPadding(activity.dp(14), activity.dp(4), activity.dp(14), activity.dp(10))
            addView(ui.text(message, 13.5f, ui.danger))
        }

    private fun select(
        entry: SavedConnection,
        details: LinearLayout,
        bindStatus: (() -> Unit)? = null,
        web: Boolean = false,
    ) {
        if (connectingKey == entry.key) return
        if (!web) {
            val routes = sshRoutes(entry)
            val sshRoute =
                routes.firstOrNull { it.id == entry.lastSsh }
                    ?: routes.firstOrNull().takeIf { entry.origins.isEmpty() }
            if (sshRoute != null) {
                clearInlineSelection()
                expandedKey = null
                flow.ssh.select(sshRoute)
                return
            }
        }
        val list = content ?: return
        val wasExpanded = expandedKey == entry.key
        clearInlineSelection()
        if (wasExpanded) {
            expandedKey = null
            return
        }
        expandedKey = null
        connectingKey = entry.key
        if (bindStatus != null) {
            restoreStatusSlot = bindStatus
            bindStatus()
        }
        flow.select(entry) { message, host ->
            if (connectingKey != entry.key || content !== list) return@select
            connectingKey = null
            restoreStatusSlot = null
            bindStatus?.invoke()
            showInlineAuth(list, details, entry.key, message, host)
        }
    }

    private fun chooseRoute(hostId: String, route: WebRoute, pairAsBackup: Boolean) {
        val backupCallback: ((String?) -> Unit)? = if (pairAsBackup) ::showNotice else null
        flow.selectRoute(route.origin, hostId, backupCallback) { message, host ->
            when {
                host == null -> showNotice(message)
                host.identity.password -> {
                    val dialog =
                        AlertDialog.Builder(ui.dialogContext())
                            .setTitle(labels["route." + route.kind])
                            .setNegativeButton(labels["common.cancel"], null)
                            .create()
                    dialog.setView(
                        lanPasswordView(activity, ConnectionUi(activity, ui.dark)) {
                            password,
                            onError ->
                            flow.login(
                                host,
                                password,
                                { error ->
                                    if (error == null) dialog.dismiss() else onError(error)
                                },
                                backupCallback?.let { notify ->
                                    { error ->
                                        if (error == null) dialog.dismiss()
                                        notify(error)
                                    }
                                },
                            )
                        },
                    )
                    dialog.show()
                }
                host.isLan -> {
                    val dialog =
                        AlertDialog.Builder(ui.dialogContext())
                            .setTitle(labels["route." + route.kind])
                            .setNegativeButton(labels["common.cancel"], null)
                            .create()
                    val onBackup: ((String?) -> Unit)? = backupCallback?.let { notify ->
                        { error ->
                            if (error == null) dialog.dismiss()
                            notify(error)
                        }
                    }
                    fun pair(manual: Boolean) {
                        dialog.dismiss()
                        if (pairAsBackup) flow.pairRoute(host, manual, ::showNotice)
                        else flow.pairHost(host, manual, ::showNotice)
                    }
                    dialog.setView(
                        lanPairingView(
                            activity,
                            ConnectionUi(activity, ui.dark),
                            submitCode = { code, onError ->
                                flow.login(
                                    host,
                                    code,
                                    { error ->
                                        if (error == null && !pairAsBackup) dialog.dismiss()
                                        else onError(error)
                                    },
                                    onBackup,
                                    invite = true,
                                )
                            },
                            onScanQr = { _ -> pair(false) },
                            onEnterLink = { _ -> pair(true) },
                        ),
                    )
                    dialog.show()
                }
                else ->
                    AlertDialog.Builder(ui.dialogContext())
                        .setTitle(labels["route.pair"])
                        .setMessage(message)
                        .setPositiveButton(labels["scan.scanQr"]) { _, _ ->
                            if (pairAsBackup) flow.pairRoute(host, false, ::showNotice)
                            else flow.pairHost(host, false, ::showNotice)
                        }
                        .setNeutralButton(labels["scan.enterAddress"]) { _, _ ->
                            if (pairAsBackup) flow.pairRoute(host, true, ::showNotice)
                            else flow.pairHost(host, true, ::showNotice)
                        }
                        .setNegativeButton(labels["common.cancel"], null)
                        .show()
            }
        }
    }

    private fun showNotice(message: String?) {
        notice = message
        render()
    }

    private fun refresh() {
        if (checking) return
        if (
            connectingKey == null &&
                expandedKey == null &&
                sshProfiles != flow.ssh.profiles.entries().associateBy(SshProfile::id)
        ) {
            render()
        }
        val savedEntries = flow.store.entries()
        val probeTargets =
            savedEntries
                .filter { it.origins.isNotEmpty() || !it.advertised.isNullOrEmpty() }
                .toMutableList()
        if (current != null && probeTargets.none(::isCurrent)) {
            fallbackActiveEntry()?.let(probeTargets::add)
        }
        if (probeTargets.isEmpty()) return
        checking = true
        refreshHeaderSlot?.let(::updateRefreshHeader)
        val workers = Executors.newFixedThreadPool(minOf(probeTargets.size, 4))
        val results = probeTargets.associate { entry ->
            entry to
                workers.submit<Map<String, Boolean>> {
                    probeHostRoutes(activity, entry, current.takeIf { isCurrent(entry) })
                }
        }
        workers.shutdown()
        Thread {
            val probedByHost = linkedMapOf<String, Map<String, Boolean>>()
            val updatedHealth = linkedMapOf<String, Boolean>()
            for ((entry, future) in results) {
                val map = runCatching { future.get() }.getOrDefault(emptyMap())
                if (entry.hostId.isNotEmpty()) {
                    probedByHost[entry.hostId] = map
                }
                updatedHealth[entry.key] = map.values.any { it }
                if (current != null && isCurrent(entry)) {
                    updatedHealth[current] = map[current] == true
                }
            }
            if (current != null && current !in updatedHealth) {
                updatedHealth[current] = inspectConnection(current) != null
            }
            activity.runOnUiThread {
                checking = false
                if (content == null) return@runOnUiThread
                val noticeBefore = notice
                if (current != null && health[current] == true && updatedHealth[current] == false) {
                    notice = labels["connection.hostOffline"]
                } else if (
                    updatedHealth[current] == true && notice == labels["connection.hostOffline"]
                ) {
                    notice = null
                }
                val changed =
                    health != updatedHealth ||
                        routeReachability != probedByHost ||
                        noticeBefore != notice
                health = updatedHealth
                routeReachability = probedByHost
                if (changed && connectingKey == null && expandedKey == null) {
                    render()
                } else {
                    refreshHeaderSlot?.let(::updateRefreshHeader)
                }
            }
        }
            .start()
    }

    private fun showHostSheet(entry: SavedConnection, inset: LinearLayout? = null) =
        with(ui) {
            val active = isCurrent(entry)
            val status = health[if (active) current else entry.key]
            val headerBadge =
                when {
                    active && status == false ->
                        badge(labels["connection.unavailable"], danger, dangerFill)
                    active -> badge(labels["connection.connected"], success, successFill)
                    entry.origins.isNotEmpty() && status == true ->
                        badge(labels["connection.available"], success, successFill)
                    entry.origins.isNotEmpty() && status == false ->
                        badge(labels["connection.unavailable"], danger, dangerFill)
                    entry.origins.isEmpty() ->
                        badge(labels["ssh.badge"], secondary, neutralPillFill)
                    else -> null
                }
            val initialWebRoutes = hostWebRoutes(entry, current.takeIf { active })
            val sshList = sshRoutes(entry)
            val hasDeviceKey = flow.store.hasDeviceKey(entry.hostId)
            val sheet =
                bottomSheet(
                    title = entry.label,
                    subtitle = entry.hostName.takeIf { it.isNotBlank() && it != entry.label },
                    badgeView = headerBadge,
                ) { dialog, body ->
                    if (entry.hostId.isNotEmpty()) {
                        body.section(labels["connection.hostId"]) {
                            addView(
                                LinearLayout(activity).apply {
                                    orientation = LinearLayout.HORIZONTAL
                                    gravity = Gravity.CENTER_VERTICAL
                                    setPadding(
                                        activity.dp(14),
                                        activity.dp(10),
                                        activity.dp(12),
                                        activity.dp(10),
                                    )
                                    addView(
                                        text(entry.hostId, 12.5f, secondary).apply {
                                            typeface = Typeface.MONOSPACE
                                            setTextIsSelectable(true)
                                        },
                                        LinearLayout.LayoutParams(0, -2, 1f).apply {
                                            marginEnd = activity.dp(8)
                                        },
                                    )
                                    addView(
                                        compactButton(labels["connection.copy"], primary = true) {
                                            activity
                                                .getSystemService(ClipboardManager::class.java)
                                                .setPrimaryClip(
                                                    ClipData.newPlainText(
                                                        "Wingmate",
                                                        entry.hostId,
                                                    ),
                                                )
                                            Toast.makeText(
                                                    activity,
                                                    labels["connection.copied"],
                                                    Toast.LENGTH_SHORT,
                                                )
                                                .show()
                                        },
                                    )
                                },
                            )
                        }
                    }

                    if (initialWebRoutes.isNotEmpty() || sshList.isNotEmpty()) {
                        var routesSlot: LinearLayout? = null
                        body.section(labels["connection.routesTitle"]) {
                            routesSlot =
                                LinearLayout(activity).apply {
                                    orientation = LinearLayout.VERTICAL
                                }
                            addView(routesSlot)
                        }

                        fun buildWebRouteRow(
                            route: HostRouteOption,
                            dimmed: Boolean = false,
                        ): View {
                            val canSwitch = hasDeviceKey || route.saved
                            val trailingBadge =
                                when {
                                    route.active ->
                                        badge(
                                            labels["connection.currentBadge"],
                                            success,
                                            successFill,
                                        )
                                    canSwitch ->
                                        badge(
                                            labels[if (active) "route.switch" else "route.connect"],
                                            actionInk,
                                            actionFill,
                                        )
                                    else ->
                                        badge(
                                            labels["route.pair"],
                                            secondary,
                                            neutralPillFill,
                                        )
                                }
                            return row(
                                    routeLabel(route.kind, route.interfaceKind),
                                    subtitle =
                                        originAuthority(route.origin).ifBlank { route.origin },
                                    icon = R.drawable.ic_link,
                                    tone =
                                        if (route.active) SettingsUi.Tone.SUCCESS
                                        else SettingsUi.Tone.HELP,
                                    trailing = trailingBadge,
                                    showChevron = !route.active,
                                    action =
                                        if (route.active) null
                                        else {
                                            {
                                                dialog.dismiss()
                                                if (entry.hostId.isNotEmpty()) {
                                                    chooseRoute(
                                                        entry.hostId,
                                                        WebRoute(
                                                            route.kind,
                                                            route.origin,
                                                            route.interfaceKind,
                                                        ),
                                                        pairAsBackup = active && !canSwitch,
                                                    )
                                                } else if (inset != null) {
                                                    select(entry, inset, web = true)
                                                }
                                            }
                                        },
                                )
                                .apply { if (dimmed) alpha = 0.65f }
                        }

                        fun populateRoutes(reachMap: Map<String, Boolean>?) {
                            val container = routesSlot ?: return
                            container.removeAllViews()
                            val webRoutes =
                                hostWebRoutes(entry, current.takeIf { active }, reachMap)
                            val reachableWeb =
                                if (reachMap == null) webRoutes.filter { it.active }
                                else webRoutes.filter { it.active || reachMap[it.origin] == true }
                            val unreachableWeb =
                                if (reachMap == null) emptyList()
                                else webRoutes.filter { !it.active && reachMap[it.origin] != true }

                            if (reachMap == null && webRoutes.any { !it.active }) {
                                container.addView(
                                    LinearLayout(activity).apply {
                                        orientation = LinearLayout.HORIZONTAL
                                        gravity = Gravity.CENTER_VERTICAL
                                        setPadding(
                                            activity.dp(14),
                                            activity.dp(10),
                                            activity.dp(14),
                                            activity.dp(10),
                                        )
                                        addView(
                                            spinner(14, actionInk),
                                            LinearLayout.LayoutParams(
                                                    activity.dp(14),
                                                    activity.dp(14),
                                                )
                                                .apply { marginEnd = activity.dp(8) },
                                        )
                                        addView(text(labels["route.probingRoutes"], 13f, tertiary))
                                    },
                                )
                            }

                            for (route in reachableWeb) {
                                container.addView(buildWebRouteRow(route))
                            }
                            for (profile in sshList) {
                                val activeSsh = active && ssh?.profileId == profile.id
                                container.addView(
                                    row(
                                        "${labels["ssh.badge"]} · ${profile.name}",
                                        subtitle = profile.target.address,
                                        icon = R.drawable.ic_terminal,
                                        tone =
                                            if (activeSsh) SettingsUi.Tone.SUCCESS
                                            else SettingsUi.Tone.HOSTS,
                                        trailing =
                                            if (activeSsh)
                                                badge(
                                                    labels["connection.currentBadge"],
                                                    success,
                                                    successFill,
                                                )
                                            else null,
                                        showChevron = !activeSsh,
                                        action =
                                            if (activeSsh) null
                                            else {
                                                {
                                                    dialog.dismiss()
                                                    flow.ssh.select(profile)
                                                }
                                            },
                                    ),
                                )
                            }

                            if (reachMap != null && reachableWeb.isEmpty() && sshList.isEmpty()) {
                                container.addView(
                                    LinearLayout(activity).apply {
                                        setPadding(
                                            activity.dp(14),
                                            activity.dp(12),
                                            activity.dp(14),
                                            activity.dp(10),
                                        )
                                        addView(
                                            text(labels["route.noReachableRoutes"], 13f, tertiary),
                                        )
                                    },
                                )
                            }

                            if (unreachableWeb.isNotEmpty()) {
                                var expanded = false
                                val extraBox =
                                    LinearLayout(activity).apply {
                                        orientation = LinearLayout.VERTICAL
                                        visibility = View.GONE
                                        unreachableWeb.forEach {
                                            addView(buildWebRouteRow(it, dimmed = true))
                                        }
                                    }
                                val chevron =
                                    ImageView(activity).apply {
                                        setImageResource(R.drawable.ic_chevron_down)
                                        setColorFilter(secondary)
                                        importantForAccessibility =
                                            View.IMPORTANT_FOR_ACCESSIBILITY_NO
                                    }
                                val toggle =
                                    LinearLayout(activity).apply {
                                        orientation = LinearLayout.HORIZONTAL
                                        gravity = Gravity.CENTER_VERTICAL
                                        setPadding(
                                            activity.dp(14),
                                            activity.dp(10),
                                            activity.dp(14),
                                            activity.dp(10),
                                        )
                                        addView(
                                            text(
                                                labels["route.unreachableRoutes"].format(
                                                    unreachableWeb.size,
                                                ),
                                                13f,
                                                secondary,
                                                bold = true,
                                            ),
                                            LinearLayout.LayoutParams(0, -2, 1f),
                                        )
                                        addView(
                                            chevron,
                                            LinearLayout.LayoutParams(
                                                activity.dp(16),
                                                activity.dp(16),
                                            ),
                                        )
                                        setOnClickListener {
                                            expanded = !expanded
                                            animateLocalChange(body, extraBox)
                                            extraBox.visibility =
                                                if (expanded) View.VISIBLE else View.GONE
                                            chevron
                                                .animate()
                                                .rotation(if (expanded) 180f else 0f)
                                                .setDuration(200)
                                                .start()
                                        }
                                    }
                                container.addView(toggle)
                                container.addView(extraBox)
                            }
                        }

                        val cached = routeReachability[entry.hostId]
                        populateRoutes(cached)
                        if (cached == null && initialWebRoutes.isNotEmpty()) {
                            Thread {
                                val probed =
                                    probeHostRoutes(activity, entry, current.takeIf { active })
                                activity.runOnUiThread {
                                    if (entry.hostId.isNotEmpty()) {
                                        routeReachability =
                                            routeReachability + (entry.hostId to probed)
                                    }
                                    if (dialog.isShowing) {
                                        animateLocalChange(body, routesSlot, duration = 180)
                                        populateRoutes(probed)
                                    }
                                }
                            }
                                .start()
                        }
                    }

                    body.section(labels["connection.manageHost"]) {
                        addView(
                            row(
                                labels["connection.rename"],
                                showChevron = true,
                                action = {
                                    dialog.dismiss()
                                    rename(entry)
                                },
                            ),
                        )
                        if (active) {
                            addView(
                                row(
                                    labels["connection.disconnect"],
                                    showChevron = false,
                                    action = {
                                        dialog.dismiss()
                                        disconnect()
                                    },
                                ),
                            )
                        }
                        addView(
                            row(
                                labels["connection.delete"],
                                titleColor = danger,
                                showChevron = false,
                                action = {
                                    dialog.dismiss()
                                    delete(entry)
                                },
                            ),
                        )
                    }
                }
            sheet.show()
        }

    private fun rename(entry: SavedConnection) {
        val input =
            EditText(ui.dialogContext()).apply {
                setText(entry.label)
                setSelectAllOnFocus(true)
                setSingleLine()
                setTextColor(ui.primaryText)
                contentDescription = labels["connection.name"]
            }
        val box =
            LinearLayout(activity).apply {
                orientation = LinearLayout.VERTICAL
                setPadding(activity.dp(20), activity.dp(8), activity.dp(20), activity.dp(4))
                addView(input)
            }
        AlertDialog.Builder(ui.dialogContext())
            .setTitle(labels["connection.rename"])
            .setView(box)
            .setNegativeButton(labels["common.cancel"], null)
            .setPositiveButton(labels["common.save"]) { _, _ ->
                val name = input.text.toString().trim()
                if (name.isNotEmpty()) flow.store.rename(entry.key, name)
                render()
            }
            .show()
    }

    private fun delete(entry: SavedConnection) {
        val active = isCurrent(entry)
        AlertDialog.Builder(ui.dialogContext())
            .setTitle(labels["connection.delete"])
            .setMessage(
                if (active) labels["connection.deleteCurrentConfirm"]
                else labels["connection.deleteConfirm"],
            )
            .setNegativeButton(labels["common.cancel"], null)
            .setPositiveButton(labels["connection.delete"]) { _, _ ->
                flow.store.forget(entry.key)
                val cookies = CookieManager.getInstance()
                for (origin in entry.origins) {
                    val secure = if (origin.startsWith("https:")) "; Secure" else ""
                    val name = sessionCookieName(origin)
                    cookies.setCookie(origin, "$name=; Path=/; Max-Age=0; HttpOnly$secure")
                }
                cookies.flush()
                if (active) disconnect() else render()
            }
            .show()
    }

    private fun disconnect() {
        activity.startActivity(
            Intent(activity, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
                .putExtra(OPEN_HOST_SELECTION, true),
        )
        activity.finish()
    }
}
