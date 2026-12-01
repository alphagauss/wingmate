(() => {
  if (window.__WINGMATE_ROUTE_PAGE__) return;
  const rows = '[data-row-key^="session:"]';
  const editors =
    'textarea,input:not([type=hidden]),[contenteditable=true],[contenteditable=""]';
  const edited = new Set();
  let needsConfirmation = false;
  function value(el) {
    if (el.isContentEditable) return el.textContent.trim();
    if (el.type === 'file') return !!el.files?.length;
    return (
      !['button', 'submit', 'checkbox', 'radio', 'range', 'color'].includes(
        el.type,
      ) && el.value
    );
  }
  document.addEventListener(
    'input',
    (event) => {
      if (!event.target?.matches?.(editors) || needsConfirmation) return;
      for (const item of edited) if (!value(item)) edited.delete(item);
      if (value(event.target)) edited.add(event.target);
      if (edited.size > 16) {
        needsConfirmation = true;
        edited.clear();
      }
    },
    true,
  );
  document.addEventListener(
    'change',
    (event) => {
      if (event.target?.files?.length) needsConfirmation = true;
    },
    true,
  );
  document.addEventListener(
    'drop',
    (event) => {
      if (event.dataTransfer?.files?.length) needsConfirmation = true;
    },
    true,
  );
  document.addEventListener(
    'paste',
    (event) => {
      if (event.clipboardData?.files?.length) needsConfirmation = true;
    },
    true,
  );
  function checkpoint() {
    if (
      document.readyState !== 'complete' ||
      location.search ||
      location.hash ||
      needsConfirmation ||
      [...edited].some(value) ||
      document.querySelector(
        'dialog[open],[role=dialog],[aria-busy=true],progress,[data-chat-running]:not([aria-hidden=true]),[data-streaming=true]',
      ) ||
      [...document.querySelectorAll(editors)].some(
        (el) => el === document.activeElement || value(el),
      )
    )
      return null;
    if (typeof window.renderWingmateHome === 'function') return 'recovery';
    // DSH exposes the selected session in its workspace tree and whether the chat follows its tail.
    if (!document.querySelector('[data-chat-following-tail]')) return null;
    return (
      document.querySelector(rows + '[aria-selected=true]')?.dataset.rowKey ||
      null
    );
  }
  let restoring;
  function restore(key) {
    if (checkpoint() === key) return true;
    if (key.startsWith('session:') && restoring !== key) {
      const row = [...document.querySelectorAll(rows)].find(
        (el) => el.dataset.rowKey === key,
      );
      if (row && row.getAttribute('aria-selected') !== 'true') {
        restoring = key;
        row.click();
      }
    }
    return false;
  }
  Object.defineProperty(window, '__WINGMATE_ROUTE_PAGE__', {
    value: Object.freeze({ checkpoint, restore }),
  });
})();
