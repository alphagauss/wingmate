package dev.wingmate.mobile.remote

import android.content.SharedPreferences
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.InsetDrawable
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.widget.FrameLayout
import androidx.appcompat.widget.AppCompatImageButton
import dev.wingmate.mobile.R
import dev.wingmate.mobile.i18n.ConnectionStrings
import dev.wingmate.mobile.theme.ErrorCenter
import dev.wingmate.mobile.theme.Motion
import dev.wingmate.mobile.theme.dp
import kotlin.math.abs

internal fun FrameLayout.addManagementButton(
    preferences: SharedPreferences,
    openManagement: () -> Unit,
) {
    val container = FrameLayout(context)
    val button =
        AppCompatImageButton(context).apply {
            val inset = context.dp(5)
            background =
                InsetDrawable(
                    GradientDrawable().apply {
                        shape = GradientDrawable.OVAL
                        setColor(Color.parseColor("#426FBB"))
                    },
                    inset,
                )
            setImageResource(R.drawable.ic_manage)
            val padding = context.dp(14)
            setPadding(padding, padding, padding, padding)
            alpha = .66f
            contentDescription = ConnectionStrings(context)["settings.title"]
            setOnClickListener { openManagement() }
        }
    val badgeDot =
        View(context).apply {
            background =
                GradientDrawable().apply {
                    shape = GradientDrawable.OVAL
                    setColor(Color.parseColor("#EC1313"))
                    setStroke(context.dp(1), Color.WHITE)
                }
            visibility = if (ErrorCenter.count() > 0) View.VISIBLE else View.GONE
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        }
    val touchSize = context.dp(48)
    container.addView(button, FrameLayout.LayoutParams(-1, -1))
    val dotSize = context.dp(10)
    container.addView(
        badgeDot,
        FrameLayout.LayoutParams(dotSize, dotSize, Gravity.TOP or Gravity.END).apply {
            topMargin = context.dp(5)
            marginEnd = context.dp(5)
        },
    )
    addView(container, FrameLayout.LayoutParams(touchSize, touchSize, Gravity.TOP or Gravity.LEFT))
    val syncErrorBadge = {
        badgeDot.post {
            badgeDot.visibility = if (ErrorCenter.count() > 0) View.VISIBLE else View.GONE
        }
        Unit
    }
    var unobserveErrors: (() -> Unit)? = null
    container.addOnAttachStateChangeListener(
        object : View.OnAttachStateChangeListener {
            override fun onViewAttachedToWindow(v: View) {
                unobserveErrors?.invoke()
                unobserveErrors = ErrorCenter.observe(syncErrorBadge)
                syncErrorBadge()
            }

            override fun onViewDetachedFromWindow(v: View) {
                unobserveErrors?.invoke()
                unobserveErrors = null
            }
        },
    )
    fun highlight(active: Boolean) {
        val targetAlpha = if (active) 1f else .66f
        val scale = if (active) 1.08f else 1f
        container.animate().cancel()
        if (!Motion.animationsEnabled(context)) {
            button.alpha = targetAlpha
            container.scaleX = scale
            container.scaleY = scale
            return
        }
        button.alpha = targetAlpha
        container
            .animate()
            .scaleX(scale)
            .scaleY(scale)
            .setDuration(Motion.FEEDBACK_MS)
            .setInterpolator(Motion.standard)
            .start()
    }

    val margin = context.dp(12)
    val touchSlop = ViewConfiguration.get(context).scaledTouchSlop
    var xFraction = preferences.getFloat("management_x", 1f)
    var yFraction = preferences.getFloat("management_y", .46f)

    fun horizontalInset() = minOf(margin, (width - container.width).coerceAtLeast(0) / 2)
    fun verticalInset() = minOf(margin, (height - container.height).coerceAtLeast(0) / 2)
    fun horizontalTravel() = (width - container.width - 2 * horizontalInset()).coerceAtLeast(0)
    fun verticalTravel() = (height - container.height - 2 * verticalInset()).coerceAtLeast(0)
    fun placeButton() {
        container.x = horizontalInset() + xFraction * horizontalTravel()
        container.y = verticalInset() + yFraction * verticalTravel()
    }
    addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ -> placeButton() }
    container.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ -> placeButton() }

    var tracking = false
    var dragging = false
    var downX = 0f
    var downY = 0f
    var startX = 0f
    var startY = 0f
    button.setOnTouchListener { _, event ->
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                tracking = true
                dragging = false
                downX = event.rawX
                downY = event.rawY
                startX = container.x
                startY = container.y
                button.isPressed = true
                highlight(true)
            }
            MotionEvent.ACTION_MOVE ->
                if (tracking) {
                    val dx = event.rawX - downX
                    val dy = event.rawY - downY
                    if (dragging || maxOf(abs(dx), abs(dy)) > touchSlop) {
                        dragging = true
                        button.isPressed = false
                        val left = horizontalInset().toFloat()
                        val top = verticalInset().toFloat()
                        container.x = (startX + dx).coerceIn(left, left + horizontalTravel())
                        container.y = (startY + dy).coerceIn(top, top + verticalTravel())
                    }
                }
            MotionEvent.ACTION_UP ->
                if (tracking) {
                    tracking = false
                    button.isPressed = false
                    highlight(false)
                    if (dragging) {
                        val travelX = horizontalTravel()
                        val travelY = verticalTravel()
                        if (travelX > 0) xFraction = (container.x - horizontalInset()) / travelX
                        if (travelY > 0) yFraction = (container.y - verticalInset()) / travelY
                        preferences
                            .edit()
                            .putFloat("management_x", xFraction)
                            .putFloat("management_y", yFraction)
                            .apply()
                    } else {
                        button.performClick()
                    }
                }
            MotionEvent.ACTION_CANCEL,
            MotionEvent.ACTION_POINTER_DOWN -> {
                tracking = false
                button.isPressed = false
                highlight(false)
                placeButton()
            }
        }
        true
    }
}
