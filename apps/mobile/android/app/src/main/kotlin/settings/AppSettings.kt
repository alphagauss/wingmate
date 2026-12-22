package dev.wingmate.mobile.settings

import android.view.View
import android.view.inputmethod.InputMethodManager
import android.widget.LinearLayout
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.WindowCompat
import androidx.core.widget.doAfterTextChanged
import dev.wingmate.mobile.R
import dev.wingmate.mobile.i18n.ConnectionStrings
import dev.wingmate.mobile.phoneSettings
import dev.wingmate.mobile.remote.ConnectionFlow
import dev.wingmate.mobile.remote.RemoteHostSettings
import dev.wingmate.mobile.remote.SshWorkbench
import dev.wingmate.mobile.theme.ConnectionUi
import dev.wingmate.mobile.theme.ErrorCenter
import dev.wingmate.mobile.theme.dp
import dev.wingmate.mobile.theme.showErrorDetailDialog
import dev.wingmate.mobile.theme.showErrorSnackbar

internal class AppSettings(
    private val activity: AppCompatActivity,
    private val root: View,
    workbench: View,
    private val flow: ConnectionFlow,
    current: String? = null,
    private val localCurrent: Boolean = false,
    private val localEngine: LocalEngineSettings? = null,
    ssh: SshWorkbench? = null,
    private val languageChanged: () -> Unit = {},
) {
    private val labels = ConnectionStrings(activity)
    private val phone = phoneSettings(activity)
    private val appUpdate = AppUpdateSettings(activity)
    private var theme = "system"
    private var ui = SettingsUi(activity, theme)
    private val overlay =
        SettingsOverlay(activity, workbench, ::updateSystemBars, { page != firstPage }, ::back)
    val view: View
        get() = overlay

    val showing: Boolean
        get() = overlay.showing

    private val remote =
        RemoteHostSettings(activity, flow, current, localCurrent, localEngine != null, ssh, ::close)
    private val general =
        GeneralSettings(activity) {
            languageChanged()
            render()
        }
    private var page = Page.HOME
    private var firstPage = Page.HOME
    private var searchQuery = ""
    private var fromSearch = false

    private var unobserveErrors: (() -> Unit)? = null

    init {
        phone?.observe { if (page == Page.HOME || page == Page.PHONE) refresh() }
        localEngine?.observe {
            when (page) {
                Page.HOME,
                Page.REMOTE,
                Page.LOCAL -> refresh()
                else -> Unit
            }
        }
        overlay.addOnAttachStateChangeListener(
            object : View.OnAttachStateChangeListener {
                override fun onViewAttachedToWindow(v: View) {
                    unobserveErrors?.invoke()
                    unobserveErrors = ErrorCenter.observe {
                        overlay.post {
                            if (page == Page.HOME || page == Page.ERRORS) refresh()
                        }
                    }
                }

                override fun onViewDetachedFromWindow(v: View) {
                    unobserveErrors?.invoke()
                    unobserveErrors = null
                    remote.stop()
                }
            },
        )
    }

    fun open() = open(Page.HOME)

    fun openRemote() = open(Page.REMOTE)

    fun openErrors() {
        if (!overlay.showing) open(Page.ERRORS) else if (!overlay.closing) navigate(Page.ERRORS)
    }

    fun showHostSelection() = show(Page.REMOTE)

    fun openLocal() {
        if (localEngine == null) return
        if (!overlay.showing) open(Page.LOCAL) else if (!overlay.closing) navigate(Page.LOCAL)
    }

    fun close() {
        flow.cancelConnection()
        remote.stop()
        overlay.close()
    }

    private fun open(start: Page) {
        if (overlay.showing) return
        show(start)
    }

    private fun show(start: Page) {
        firstPage = start
        fromSearch = false
        searchQuery = ""
        page = start
        render()
        overlay.open()
    }

    fun back(): Boolean {
        if (!overlay.showing) return false
        if (overlay.closing) return true
        if (page != firstPage) {
            val parent = if (fromSearch) Page.SEARCH else firstPage
            fromSearch = false
            navigate(parent, returning = true)
        } else {
            close()
        }
        return true
    }

    fun refresh() {
        if (overlay.showing && !overlay.closing) render()
    }

    fun routesChanged() {
        if (!overlay.showing || overlay.closing) return
        if (page == Page.HOME) render() else if (page == Page.REMOTE) remote.routesChanged()
    }

    fun applyTheme(next: String) {
        if (theme == next) return
        theme = next
        updateColors()
    }

    fun onConfigurationChanged() {
        if (theme == "system") ui = SettingsUi(activity, theme)
        updateSystemBars(overlay.showing)
        refresh()
    }

    private fun updateColors() {
        ui = SettingsUi(activity, theme)
        if (overlay.showing) updateSystemBars(true)
        refresh()
    }

    private fun updateSystemBars(showing: Boolean) {
        val homeColors = ConnectionUi(activity)
        root.setBackgroundColor(if (showing) ui.panelBackground else homeColors.background)
        val dark = if (showing) ui.dark else homeColors.dark
        WindowCompat.getInsetsController(activity.window, root).apply {
            isAppearanceLightStatusBars = !dark
            isAppearanceLightNavigationBars = !dark
        }
    }

    private fun navigate(next: Page, returning: Boolean = false) {
        if (page == Page.REMOTE) flow.cancelConnection()
        if (page == Page.SEARCH && next != Page.SEARCH) {
            fromSearch = next != firstPage
            activity
                .getSystemService(InputMethodManager::class.java)
                .hideSoftInputFromWindow(view.windowToken, 0)
        }
        page = next
        render(if (returning) -1 else 1)
    }

    private fun render(direction: Int = 0) {
        remote.stop()
        val actionView: View? =
            when (page) {
                Page.HOME -> ui.scanButton(labels["scan.scanQr"], ::scan)
                Page.ERRORS ->
                    if (ErrorCenter.count() > 0) {
                        ui.text(labels["errors.clear"], 14f, ui.danger, bold = true).apply {
                            setPadding(
                                activity.dp(10),
                                activity.dp(8),
                                activity.dp(6),
                                activity.dp(8),
                            )
                            setOnClickListener {
                                ErrorCenter.clear()
                                back()
                            }
                        }
                    } else null
                else -> null
            }
        overlay.setPage(
            ui.page(labels[page.title], labels["settings.back"], { back() }, actionView) {
                when (page) {
                    Page.HOME -> home(this)
                    Page.SEARCH -> search(this)
                    Page.REMOTE -> remote.attach(ui, this, localEngine?.openWorkbench)
                    Page.NOTIFICATIONS -> general.notifications(ui, this)
                    Page.PERMISSIONS -> general.permissions(ui, this)
                    Page.DIAGNOSTICS -> general.diagnostics(ui, this, remote.currentName)
                    Page.ERRORS -> renderErrors(this)
                    Page.ABOUT ->
                        general.about(ui, this) { section ->
                            appUpdate.attach(ui, section) {
                                page == Page.ABOUT &&
                                    this@AppSettings.overlay.showing &&
                                    !this@AppSettings.overlay.closing
                            }
                        }
                    Page.LOCAL -> localEngine?.render(ui, this)
                    Page.PHONE -> phone?.render(ui, this, ::refresh)
                }
            },
            direction,
        )
    }

    private fun scan() {
        flow.scan(
            { notice ->
                if (notice != null) {
                    showErrorSnackbar(root, notice, labels["scan.scanQr"]) { record ->
                        showErrorDetailDialog(activity, record) { refresh() }
                    }
                }
            },
        )
    }

    private fun renderErrors(body: LinearLayout) =
        with(ui) {
            val items = ErrorCenter.records()
            if (items.isEmpty()) {
                body.section { addView(row(labels["errors.empty"])) }
                return@with
            }
            body.section {
                items.forEach { record ->
                    val subtitle =
                        listOfNotNull(
                                record.source.takeIf { it.isNotBlank() },
                                if (record.count > 1)
                                    labels["errors.repeatCount"].format(record.count)
                                else null,
                            )
                            .joinToString(" · ")
                            .ifEmpty { null }
                    addView(
                        row(
                            record.title,
                            subtitle,
                            value = labels["errors.details"],
                            action = {
                                showErrorDetailDialog(activity, record) {
                                    if (ErrorCenter.count() == 0 && page == Page.ERRORS) back()
                                    else refresh()
                                }
                            },
                        ),
                    )
                }
            }
        }

    private fun home(body: LinearLayout) =
        with(ui) {
            body.addView(
                searchButton(labels["settings.search"]) { navigate(Page.SEARCH) },
                LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = activity.dp(16) },
            )
            body.section {
                addView(
                    row(
                        labels["connection.currentConnection"],
                        remote.currentName?.let {
                            listOfNotNull(it, remote.currentMethod).joinToString(" · ")
                        } ?: labels["connection.noConnection"],
                        value =
                            labels[
                                if (remote.currentName != null) "settings.switchHost"
                                else "settings.hostManagement"],
                        icon = R.drawable.ic_settings_host,
                        action = { navigate(Page.REMOTE) },
                    ),
                )
                localEngine?.let {
                    addView(
                        row(
                            labels["localAgent.title"],
                            it.summary,
                            icon = R.drawable.ic_settings_engine,
                            action = ::openLocal,
                        ),
                    )
                }
                phone?.let {
                    addView(
                        row(
                            labels["phone.title"],
                            value = it.summary,
                            icon = R.drawable.ic_settings_phone,
                            action = { navigate(Page.PHONE) },
                        ),
                    )
                }
            }
            for ((group, tone, entries) in groups()) {
                body.section(labels[group]) {
                    entries.forEach { item ->
                        addView(
                            row(
                                labels[item.title],
                                value = item.value,
                                icon = item.icon,
                                tone = tone,
                                action = item.action,
                            ),
                        )
                    }
                }
            }
        }

    private fun search(body: LinearLayout) =
        with(ui) {
            val input = search(labels["settings.search"])
            input.setText(searchQuery)
            body.addView(input)
            val matches =
                LinearLayout(activity).apply {
                    orientation = LinearLayout.VERTICAL
                    setPadding(0, activity.dp(16), 0, 0)
                }
            body.addView(matches)
            val items =
                groups().flatMap { it.items } +
                    item(
                        Page.REMOTE,
                        R.drawable.ic_settings_host,
                        keywords =
                            listOf(
                                "settings.switchHost",
                                "connection.recentConnections",
                                "connection.currentConnection",
                                "ssh.title",
                            ),
                    ) +
                    listOfNotNull(
                        localEngine?.let { item(Page.LOCAL, R.drawable.ic_settings_engine) },
                        phone?.let { item(Page.PHONE, R.drawable.ic_settings_phone) },
                    )
            fun update(query: String) {
                matches.removeAllViews()
                val needle = query.trim()
                val found = items.filter { item ->
                    (listOf(item.title) + item.keywords).any { key ->
                        labels[key].contains(needle, ignoreCase = true)
                    }
                }
                matches.section {
                    if (found.isEmpty()) addView(row(labels["settings.noResults"]))
                    found.forEach { item ->
                        addView(row(labels[item.title], icon = item.icon, action = item.action))
                    }
                }
            }
            input.doAfterTextChanged {
                searchQuery = it.toString()
                update(searchQuery)
            }
            update(searchQuery)
        }

    private fun groups(): List<Group> = buildList {
        add(
            Group(
                "settings.general",
                SettingsUi.Tone.GENERAL,
                listOf(
                    Item(
                        "settings.language",
                        R.drawable.ic_manage,
                        general.languageName,
                        general::language,
                    ),
                    item(
                        Page.NOTIFICATIONS,
                        R.drawable.ic_settings_bell,
                        general.state(general.notificationsEnabled),
                    ),
                    item(Page.PERMISSIONS, R.drawable.ic_settings_shield),
                ),
            ),
        )
        add(
            Group(
                "settings.help",
                SettingsUi.Tone.HELP,
                buildList {
                    val errorCount = ErrorCenter.count()
                    if (errorCount > 0) {
                        add(
                            item(
                                Page.ERRORS,
                                R.drawable.ic_settings_info,
                                errorCount.toString(),
                            ),
                        )
                    }
                    add(item(Page.DIAGNOSTICS, R.drawable.ic_settings_engine))
                    add(item(Page.ABOUT, R.drawable.ic_settings_info, general.version))
                },
            ),
        )
    }

    private fun item(
        page: Page,
        icon: Int,
        value: String? = null,
        keywords: List<String> = emptyList(),
    ) = Item(page.title, icon, value, { navigate(page) }, keywords)

    private data class Item(
        val title: String,
        val icon: Int,
        val value: String? = null,
        val action: () -> Unit,
        val keywords: List<String> = emptyList(),
    )

    private data class Group(val title: String, val tone: SettingsUi.Tone, val items: List<Item>)

    private enum class Page(val title: String) {
        HOME("settings.title"),
        SEARCH("settings.search"),
        REMOTE("settings.hostManagement"),
        NOTIFICATIONS("settings.taskNotifications"),
        PERMISSIONS("settings.permissions"),
        DIAGNOSTICS("settings.diagnostics"),
        ERRORS("errors.title"),
        ABOUT("settings.about"),
        LOCAL("localAgent.title"),
        PHONE("phone.title"),
    }
}
