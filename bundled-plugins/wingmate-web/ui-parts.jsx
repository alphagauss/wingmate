/**
 * Wingmate 后台服务共用的 DSH 风格基础控件：
 * 行容器、复制到剪贴板、下拉选择菜单、低重绘折叠区、细轨进度条、删除按钮。
 */

import { createMotionComponents } from '../../packages/motion/react.js';

export function createUiParts(react, primitives) {
  const { createElement: h, useEffect, useRef, useState } = react;
  const { ContentReveal, LayoutFlow, LayoutGroup, useDelayedPending } =
    createMotionComponents(react);
  const {
    Button,
    IconCheckOutlineRegular,
    IconChevronDownOutlineRegular,
    IconCopyOutlineRegular,
    IconTrashOutlineRegular,
    Menu,
    StateDot,
    writeClipboard,
  } = primitives;

  function SettingRow({
    label,
    children,
    control,
    compact,
    wrap,
    divider,
    className,
  }) {
    const classes = [
      'wm-row',
      compact && 'wm-row-compact',
      wrap && 'wm-row-wrap',
      divider && 'wm-row-divider',
      className,
    ]
      .filter(Boolean)
      .join(' ');
    return (
      <div className={classes}>
        <div className="wm-row-main">
          <div className="wm-row-label">{label}</div>
          {children}
        </div>
        {control !== undefined && control !== null && control !== false && (
          <div className="wm-row-control">{control}</div>
        )}
      </div>
    );
  }

  /** 带 1 秒自动复位和手动复制回退的剪贴板按钮。 */
  function CopyButton({
    value,
    children = '复制链接',
    copiedLabel = '已复制',
    variant = 'outline',
    size = 'sm',
    ariaLabel,
    disabled,
  }) {
    const [copied, setCopied] = useState(false);
    const [manual, setManual] = useState(false);
    const timer = useRef(null);

    useEffect(() => {
      setCopied(false);
      setManual(false);
      if (timer.current !== null) {
        clearTimeout(timer.current);
        timer.current = null;
      }
    }, [value]);

    useEffect(
      () => () => {
        if (timer.current !== null) clearTimeout(timer.current);
      },
      [],
    );

    async function handleCopy() {
      if (copied || disabled || !value) return;
      const ok = writeClipboard
        ? await writeClipboard(value)
        : await navigator.clipboard
            ?.writeText(value)
            .then(() => true)
            .catch(() => false);
      if (ok) {
        setManual(false);
        setCopied(true);
        timer.current = setTimeout(() => {
          timer.current = null;
          setCopied(false);
        }, 1200);
      } else {
        setManual(true);
      }
    }

    return (
      <div className="wm-stack">
        <div className="wm-actions">
          <Button
            size={size}
            variant={variant}
            disabled={disabled}
            aria-label={ariaLabel}
            icon={
              copied ? (
                <IconCheckOutlineRegular size={14} />
              ) : (
                <IconCopyOutlineRegular size={14} />
              )
            }
            onClick={() => void handleCopy()}
          >
            {copied ? copiedLabel : children}
          </Button>
          {manual && (
            <span className="wm-muted" role="status">
              请手动复制下方内容
            </span>
          )}
        </div>
        {manual && <code className="wm-code">{value}</code>}
      </div>
    );
  }

  /** 基于 DSH Menu 的下拉选择器，替代浏览器原生 select。 */
  function SelectMenu({
    value,
    options,
    onChange,
    label,
    placeholder = '请选择',
    disabled = false,
    compact = false,
    renderValue,
  }) {
    const [open, setOpen] = useState(false);
    const current = options.find((item) => item.value === value);
    const items = options.map((item) => ({
      id: item.value,
      label: item.label,
      disabled: item.disabled,
    }));

    return (
      <Menu
        open={open && !disabled}
        autoFocus
        portal
        minWidthFromAnchor
        side="bottom"
        selectedId={value}
        items={items}
        onClose={() => setOpen(false)}
        onSelect={(next) => {
          setOpen(false);
          if (next !== value) onChange(next);
        }}
        anchor={
          <button
            type="button"
            className={
              compact ? 'wm-selector wm-selector-compact' : 'wm-selector'
            }
            aria-label={label}
            aria-haspopup="menu"
            aria-expanded={open && !disabled}
            title={current?.title ?? current?.label}
            disabled={disabled}
            onClick={() => {
              if (!disabled) setOpen((prev) => !prev);
            }}
            onKeyDown={(event) => {
              if (
                !open &&
                !disabled &&
                (event.key === 'ArrowDown' || event.key === 'ArrowUp')
              ) {
                event.preventDefault();
                setOpen(true);
              }
            }}
          >
            {current && renderValue ? (
              renderValue(current)
            ) : (
              <span className="wm-selector-label">
                {current ? current.label : placeholder}
              </span>
            )}
            <IconChevronDownOutlineRegular
              size={14}
              className={open ? 'wm-chevron wm-chevron-open' : 'wm-chevron'}
            />
          </button>
        }
      />
    );
  }

  /**
   * 显式折叠区块：外框在状态边界一次提交真实尺寸，通过有界裁剪揭示平滑展开/收起，
   * 仅箭头旋转与视口反向位移使用合成属性，不对 height / max-height 逐帧重排。
   */
  function DisclosureSection({
    title,
    summary,
    open,
    onToggle,
    variant = 'card',
    children,
  }) {
    const inline = variant === 'inline';
    return (
      <div
        className={
          inline ? 'wm-disclosure' : 'wm-disclosure wm-disclosure-card'
        }
      >
        <button
          type="button"
          className={
            inline
              ? 'wm-disclosure-trigger wm-disclosure-trigger-inline'
              : 'wm-disclosure-trigger'
          }
          aria-expanded={open}
          onClick={onToggle}
        >
          <span className="wm-card-title-group">
            <span>{title}</span>
            {summary && <span className="wm-muted">{summary}</span>}
          </span>
          <IconChevronDownOutlineRegular
            size={14}
            className={open ? 'wm-chevron wm-chevron-open' : 'wm-chevron'}
          />
        </button>
        <ContentReveal open={open}>
          <div className="wm-disclosure-body">{children}</div>
        </ContentReveal>
      </div>
    );
  }

  /** 细轨进度条：仅通过 transform: scaleX / translateX 更新进度，避免逐帧重排。 */
  function ProgressBar({ value, max, label }) {
    const measured = typeof max === 'number' && max > 0 && value !== undefined;
    const ratio = measured ? Math.max(0, Math.min(1, value / max)) : 0;
    return (
      <div
        className="wm-progress-track"
        role="progressbar"
        aria-label={label}
        aria-valuemin={measured ? 0 : undefined}
        aria-valuemax={measured ? max : undefined}
        aria-valuenow={measured ? Math.min(max, Math.max(0, value)) : undefined}
        aria-valuetext={measured ? `${Math.round(ratio * 100)}%` : undefined}
      >
        <div
          className={
            measured
              ? 'wm-progress-fill'
              : 'wm-progress-fill wm-progress-indeterminate'
          }
          style={measured ? { transform: `scaleX(${ratio})` } : undefined}
        />
      </div>
    );
  }

  function StatusIndicator({ state, children, error }) {
    return (
      <span
        className={
          error ? 'wm-status-line wm-status-line-error' : 'wm-status-line'
        }
        role={error ? 'alert' : 'status'}
      >
        {state && <StateDot state={state} />}
        <span>{children}</span>
      </span>
    );
  }

  function RemoveRecord({ name, disabled, onClick }) {
    const label = '删除 ' + name;
    return (
      <Button
        size="sm"
        variant="ghost"
        className="wm-delete-btn wm-icon-btn"
        icon={<IconTrashOutlineRegular size={16} />}
        title={label}
        aria-label={label}
        disabled={disabled}
        onClick={onClick}
      />
    );
  }

  return {
    SettingRow,
    CopyButton,
    SelectMenu,
    DisclosureSection,
    ProgressBar,
    StatusIndicator,
    RemoveRecord,
    LayoutFlow,
    LayoutGroup,
    ContentReveal,
    useDelayedPending,
  };
}
