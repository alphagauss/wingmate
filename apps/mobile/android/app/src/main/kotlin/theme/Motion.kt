package dev.wingmate.mobile.theme

import android.animation.ValueAnimator
import android.content.Context
import android.os.Build
import android.provider.Settings
import android.transition.ChangeBounds
import android.transition.Fade
import android.transition.TransitionManager
import android.transition.TransitionSet
import android.view.View
import android.view.ViewGroup
import android.view.animation.Interpolator
import android.view.animation.PathInterpolator

/** Wingmate Android 原生界面统一动效基线： 对齐 docs/ui-motion.md 的语义时长、缓动曲线、局部横纵向平滑补位及系统减动效适配。 */
internal object Motion {
    const val FEEDBACK_MS: Long = 100L
    const val POPOVER_MS: Long = 120L
    const val POPOVER_EXIT_MS: Long = 100L
    const val CONTROL_MS: Long = 160L
    const val SURFACE_MS: Long = 200L
    const val PAGE_SLIDE_MS: Long = 240L
    const val MIN_GESTURE_MS: Long = 100L

    val standard: Interpolator = PathInterpolator(0.4f, 0f, 0.2f, 1f)
    val popover: Interpolator = PathInterpolator(0.2f, 0.9f, 0.3f, 1f)
    val emphasized: Interpolator = PathInterpolator(0.16f, 1f, 0.3f, 1f)

    fun animationsEnabled(context: Context): Boolean =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            ValueAnimator.areAnimatorsEnabled()
        } else {
            Settings.Global.getFloat(
                context.contentResolver,
                Settings.Global.ANIMATOR_DURATION_SCALE,
                1f,
            ) > 0f
        }

    fun beginLayoutTransition(
        root: ViewGroup,
        fadeTarget: View? = null,
        durationMs: Long = CONTROL_MS,
    ) {
        TransitionManager.endTransitions(root)
        if (!animationsEnabled(root.context)) return
        TransitionManager.beginDelayedTransition(
            root,
            TransitionSet().apply {
                ordering = TransitionSet.ORDERING_TOGETHER
                duration = durationMs
                interpolator = emphasized
                addTransition(ChangeBounds())
                if (fadeTarget != null) addTransition(Fade().addTarget(fadeTarget))
            },
        )
    }

    fun rotateChevron(view: View, expanded: Boolean) {
        view.animate().cancel()
        val target = if (expanded) 180f else 0f
        if (!animationsEnabled(view.context)) {
            view.rotation = target
            return
        }
        view.animate().rotation(target).setDuration(CONTROL_MS).setInterpolator(emphasized).start()
    }

    fun fadeOutAndHide(view: View, durationMs: Long = FEEDBACK_MS, onEnd: () -> Unit = {}) {
        view.animate().cancel()
        if (view.visibility != View.VISIBLE || !animationsEnabled(view.context)) {
            view.alpha = 1f
            view.visibility = View.GONE
            onEnd()
            return
        }
        view
            .animate()
            .alpha(0f)
            .setDuration(durationMs)
            .setInterpolator(standard)
            .withEndAction {
                view.visibility = View.GONE
                view.alpha = 1f
                onEnd()
            }
            .start()
    }
}
