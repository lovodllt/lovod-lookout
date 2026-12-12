import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { ANDROID, savedSyncAddress, saveSyncAddress } from "./boardTransport";
import { AndroidConnection } from "./components/AndroidConnection";
import { DEMO } from "./api";
import { handleAndroidBack } from "./androidBack";
import "./styles.css";

if (ANDROID) window.addEventListener("lookout-back", handleAndroidBack);

function AndroidApp() {
  const [origin, setOrigin] = useState(savedSyncAddress);
  const [editing, setEditing] = useState(false);
  function connect(next: string) {
    saveSyncAddress(next);
    if (next !== origin) {
      const url = new URL(location.href);
      url.searchParams.delete("task");
      history.replaceState(null, "", url);
      setOrigin(next);
    }
    setEditing(false);
  }
  if (DEMO) return <App onConnectionSettings={() => location.replace("/")} />;
  return <>
    {origin && <App key={origin} onConnectionSettings={() => setEditing(true)} />}
    {(!origin || editing) && <AndroidConnection current={origin} onConnect={connect}
      onClose={origin ? () => setEditing(false) : undefined} />}
  </>;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {ANDROID ? <AndroidApp /> : <App />}
  </StrictMode>,
);
