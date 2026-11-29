// Keep the native select as the form value while rendering the same control in each WebView.
export function mountPicker(select) {
  const root = document.createElement('div');
  root.className = 'connection-picker';
  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'picker-trigger';
  trigger.id = select.id + '-trigger';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  const value = document.createElement('span');
  value.id = select.id + '-value';
  trigger.append(value);
  const list = document.createElement('div');
  list.id = select.id + '-list';
  list.className = 'picker-list';
  list.setAttribute('role', 'listbox');
  list.hidden = true;
  trigger.setAttribute('aria-controls', list.id);
  const [label] = select.labels;
  label.id ||= select.id + '-label';
  label.htmlFor = trigger.id;
  trigger.setAttribute('aria-labelledby', label.id + ' ' + value.id);
  list.setAttribute('aria-labelledby', label.id);
  select.hidden = true;
  select.tabIndex = -1;
  select.after(root);
  root.append(select, trigger, list);
  let rows = [];

  function dismiss(restoreFocus = false) {
    if (list.hidden) return;
    list.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    if (restoreFocus) trigger.focus({ preventScroll: true });
  }

  function sync() {
    const option = select.selectedOptions[0];
    const text = option?.value
      ? (option.dataset.summary ?? option.label)
      : select.dataset.placeholder;
    value.textContent = text;
    trigger.title = text;
    trigger.disabled =
      select.disabled ||
      ![...select.options].some((item) => item.value && !item.disabled);
    if (trigger.disabled) dismiss();
    if (select.validity.valid) trigger.removeAttribute('aria-invalid');
    for (const row of rows) {
      const chosen = row.dataset.value === select.value;
      row.hidden = !row.dataset.value && !select.value;
      row.setAttribute('aria-selected', String(chosen));
    }
  }

  function render() {
    rows = [...select.options]
      .filter((option) => !option.hidden)
      .map((option) => {
        const row = document.createElement('button');
        row.type = 'button';
        row.tabIndex = -1;
        row.setAttribute('role', 'option');
        row.dataset.value = option.value;
        row.disabled = option.disabled;
        const label = document.createElement('span');
        label.className = 'picker-option-label';
        label.textContent = option.label;
        if (option.dataset.detail) {
          const detail = document.createElement('span');
          detail.className = 'picker-option-detail';
          detail.textContent = option.dataset.detail;
          label.append(detail);
        }
        row.append(label);
        return row;
      });
    list.replaceChildren(...rows);
    sync();
  }

  function focusRow(row) {
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: 'nearest' });
  }

  function show(edge) {
    if (trigger.disabled) return;
    list.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    const available = rows.filter((row) => !row.disabled && !row.hidden);
    focusRow(
      edge === 'last'
        ? available.at(-1)
        : edge === 'first'
          ? available[0]
          : (available.find((row) => row.dataset.value === select.value) ??
            available[0]),
    );
  }

  trigger.addEventListener('click', () => {
    if (list.hidden) show();
    else dismiss();
  });
  list.addEventListener('click', (event) => {
    const row = event.target.closest('[role="option"]');
    if (!row || row.disabled || select.disabled) return;
    dismiss(true);
    if (select.value === row.dataset.value) return;
    select.value = row.dataset.value;
    sync();
    select.dispatchEvent(new Event('input', { bubbles: true }));
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  root.addEventListener('keydown', (event) => {
    const { key } = event;
    if (key === 'Escape' && !list.hidden) {
      event.preventDefault();
      dismiss(true);
      return;
    }
    if (key === 'Tab') {
      dismiss(true);
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key)) return;
    event.preventDefault();
    if (list.hidden) {
      show(key === 'Home' ? 'first' : key === 'End' ? 'last' : undefined);
      return;
    }
    const available = rows.filter((row) => !row.disabled && !row.hidden);
    const current = available.indexOf(document.activeElement);
    const last = available.length - 1;
    const next =
      key === 'Home'
        ? 0
        : key === 'End'
          ? last
          : key === 'ArrowDown'
            ? current === last
              ? 0
              : current + 1
            : current <= 0
              ? last
              : current - 1;
    focusRow(available[next]);
  });
  root.addEventListener('focusout', (event) => {
    if (!root.contains(event.relatedTarget)) dismiss();
  });
  document.addEventListener('pointerdown', (event) => {
    if (!root.contains(event.target)) dismiss();
  });
  select.addEventListener('invalid', (event) => {
    event.preventDefault();
    trigger.setAttribute('aria-invalid', 'true');
    trigger.focus();
    show();
  });
  new MutationObserver((mutations) => {
    if (mutations.some(({ type }) => type === 'childList')) render();
    else sync();
  }).observe(select, {
    childList: true,
    attributes: true,
    attributeFilter: ['disabled', 'data-placeholder'],
  });
  render();
  return { sync, focus: () => trigger.focus() };
}
