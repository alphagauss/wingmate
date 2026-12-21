// Keep the native select as the form value while rendering the same control in each WebView.
export function mountPicker(select, remove) {
  const root = document.createElement('div');
  root.className = 'connection-picker';
  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'picker-trigger';
  trigger.id = select.id + '-trigger';
  if (!remove) trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  const value = document.createElement('span');
  value.id = select.id + '-value';
  const chevron = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  chevron.setAttribute('class', 'picker-chevron');
  chevron.setAttribute('viewBox', '0 0 12 12');
  chevron.setAttribute('width', '12');
  chevron.setAttribute('height', '12');
  chevron.setAttribute('fill', 'none');
  chevron.setAttribute('stroke', 'currentColor');
  chevron.setAttribute('stroke-width', '1.4');
  chevron.setAttribute('stroke-linecap', 'round');
  chevron.setAttribute('stroke-linejoin', 'round');
  chevron.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M3 4.5 6 7.5l3-3');
  chevron.append(path);
  trigger.append(value, chevron);
  const list = document.createElement('div');
  list.id = select.id + '-list';
  list.className = 'picker-list';
  list.setAttribute('role', remove ? 'group' : 'listbox');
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
  let removing = false;
  let rendering = false;
  const selectionState = remove ? 'aria-pressed' : 'aria-selected';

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
    for (const { option, element } of rows) {
      const chosen = option.dataset.value === select.value;
      element.hidden = !option.dataset.value && !select.value;
      option.setAttribute(selectionState, String(chosen));
    }
  }

  function render() {
    const focused = rows.findIndex(({ element }) =>
      element.contains(document.activeElement),
    );
    const focusedValue = rows[focused]?.option.dataset.value;
    rows = [...select.options]
      .filter((option) => !option.hidden)
      .map((option) => {
        const row = document.createElement('button');
        row.type = 'button';
        row.tabIndex = -1;
        row.className = 'picker-option';
        if (!remove) row.setAttribute('role', 'option');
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
        if (!remove) return { option: row, element: row };
        const element = document.createElement('div');
        element.className = 'picker-row';
        element.append(row);
        if (option.value) {
          const button = document.createElement('button');
          button.className = 'picker-remove';
          button.type = 'button';
          button.tabIndex = -1;
          button.title = '删除 ' + (option.dataset.summary ?? option.label);
          button.setAttribute('aria-label', button.title);
          button.innerHTML =
            '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m4 4v5m4-5v5"/></svg>';
          button.addEventListener('click', async () => {
            if (removing || select.disabled) return;
            removing = true;
            list.setAttribute('aria-busy', 'true');
            try {
              await remove(option.value);
            } finally {
              removing = false;
              list.removeAttribute('aria-busy');
            }
          });
          element.append(button);
        }
        return { option: row, element };
      });
    rendering = true;
    list.replaceChildren(...rows.map(({ element }) => element));
    rendering = false;
    sync();
    if (focused >= 0 && !list.hidden) {
      const available = availableRows();
      focusRow(
        available.find((row) => row.option.dataset.value === focusedValue) ??
          available.find((row) => rows.indexOf(row) >= focused) ??
          available.at(-1),
      );
    }
  }

  function availableRows() {
    return rows.filter(
      ({ option, element }) => !option.disabled && !element.hidden,
    );
  }

  function focusRow(row) {
    row?.option.focus({ preventScroll: true });
    row?.element.scrollIntoView({ block: 'nearest' });
  }

  function show(edge) {
    if (trigger.disabled) return;
    list.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    const available = availableRows();
    focusRow(
      edge === 'last'
        ? available.at(-1)
        : edge === 'first'
          ? available[0]
          : (available.find(
              (row) => row.option.dataset.value === select.value,
            ) ?? available[0]),
    );
  }

  trigger.addEventListener('click', () => {
    if (list.hidden) show();
    else dismiss();
  });
  list.addEventListener('click', (event) => {
    const row = event.target.closest('.picker-option');
    if (!row || row.disabled || select.disabled || removing) return;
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
      if (remove && !list.hidden) {
        const row = rows.find(({ element }) =>
          element.contains(document.activeElement),
        );
        const button = row?.element.querySelector('.picker-remove');
        if (
          button &&
          !event.shiftKey &&
          document.activeElement === row.option
        ) {
          event.preventDefault();
          button.focus();
          return;
        }
        if (button && event.shiftKey && document.activeElement === button) {
          event.preventDefault();
          focusRow(row);
          return;
        }
      }
      dismiss(true);
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key)) return;
    event.preventDefault();
    if (list.hidden) {
      show(key === 'Home' ? 'first' : key === 'End' ? 'last' : undefined);
      return;
    }
    const available = availableRows();
    const current = available.findIndex(({ element }) =>
      element.contains(document.activeElement),
    );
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
    if (!rendering && !root.contains(event.relatedTarget)) dismiss();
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
