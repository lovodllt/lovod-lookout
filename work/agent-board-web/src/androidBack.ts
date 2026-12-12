// Dispatch through the same cancel handlers as Esc, including protected dialogs.
export function handleAndroidBack(event: Event) {
  const overlay = document.querySelector('[role="menu"], .chat-model-options');
  if (overlay) {
    overlay.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  } else {
    const dialog = Array.from(document.querySelectorAll<HTMLDialogElement>("dialog[open]")).at(-1);
    if (dialog) {
      if (dialog.classList.contains("android-connection") && !dialog.querySelector(".icon-btn")) return;
      if (dialog.dispatchEvent(new Event("cancel", { cancelable: true }))) dialog.close();
    } else {
      const back = document.querySelector<HTMLButtonElement>('.app[data-detail=true] .mobile-back');
      if (back?.offsetHeight) back.click();
      else if (document.querySelector('.app[data-page="home"]')) {
        const exit = document.querySelector<HTMLButtonElement>('[aria-label="退出演示"]');
        if (!exit) return;
        exit.click();
      } else {
        const home = document.querySelector<HTMLButtonElement>('.desk-nav button');
        if (!home) return;
        home.click();
      }
    }
  }
  event.preventDefault();
}
