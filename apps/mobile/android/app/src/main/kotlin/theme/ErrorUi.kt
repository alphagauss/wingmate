package dev.wingmate.mobile.theme

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.view.Gravity
import android.view.View
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.appcompat.app.AlertDialog
import com.google.android.material.snackbar.Snackbar
import dev.wingmate.mobile.i18n.ConnectionStrings

internal fun inlineErrorBanner(
    context: Context,
    ui: ConnectionUi,
    message: String,
    detailsLabel: String? = null,
    onDetails: (() -> Unit)? = null,
): LinearLayout {
    val fill = Color.parseColor(if (ui.dark) "#462528" else "#FEF2F2")
    val stroke = Color.parseColor(if (ui.dark) "#7F343A" else "#FECACA")
    return LinearLayout(context).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        setPadding(context.dp(12), context.dp(10), context.dp(12), context.dp(10))
        background =
            GradientDrawable().apply {
                setColor(fill)
                cornerRadius = context.dp(10).toFloat()
                setStroke(context.dp(1), stroke)
            }
        addView(
            ui.text(message, 13.5f, ui.danger).apply {
                accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
            },
            LinearLayout.LayoutParams(0, -2, 1f),
        )
        if (detailsLabel != null && onDetails != null) {
            addView(
                ui.text(detailsLabel, 13f, ui.danger, bold = true).apply {
                    setPadding(context.dp(10), context.dp(4), context.dp(4), context.dp(4))
                    setOnClickListener { onDetails() }
                },
            )
        }
    }
}

internal fun copyErrorToClipboard(context: Context, record: ErrorRecord): Boolean {
    val manager = context.getSystemService(ClipboardManager::class.java) ?: return false
    manager.setPrimaryClip(ClipData.newPlainText("Wingmate Error", ErrorCenter.copyable(record)))
    return true
}

internal fun showErrorDetailDialog(
    context: Context,
    record: ErrorRecord,
    onIgnored: (() -> Unit)? = null,
) {
    val labels = ConnectionStrings(context)
    val content =
        ScrollView(context).apply {
            setPadding(context.dp(20), context.dp(12), context.dp(20), context.dp(8))
            addView(
                TextView(context).apply {
                    text = ErrorCenter.copyable(record)
                    textSize = 12.5f
                    typeface = Typeface.MONOSPACE
                    setTextIsSelectable(true)
                },
            )
        }
    val builder =
        AlertDialog.Builder(context)
            .setTitle(record.title)
            .setView(content)
            .setPositiveButton(labels["errors.copy"]) { _, _ ->
                copyErrorToClipboard(context, record)
            }
            .setNegativeButton(android.R.string.ok, null)
    if (onIgnored != null) {
        builder.setNeutralButton(labels["errors.ignore"]) { _, _ ->
            ErrorCenter.ignore(record.id)
            onIgnored()
        }
    }
    builder.show()
}

internal fun showErrorSnackbar(
    anchor: View,
    title: String,
    source: String = "",
    details: String = "",
    onOpenDetails: ((ErrorRecord) -> Unit)? = null,
): ErrorRecord {
    val record = ErrorCenter.report(title, source, details)
    val labels = ConnectionStrings(anchor.context)
    val bar = Snackbar.make(anchor, record.title, Snackbar.LENGTH_LONG)
    if (onOpenDetails != null) {
        bar.setAction(labels["errors.details"]) { onOpenDetails(record) }
    }
    bar.show()
    return record
}
