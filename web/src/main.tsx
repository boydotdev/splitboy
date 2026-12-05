import React from "react";
import ReactDOM from "react-dom/client";
import MigrationScreen from "./MigrationScreen";
import { getOriginMigrationMode } from "./originMigration";
import { isKaraokeSurface } from "./karaoke/route";
import "./index.css";

const root = ReactDOM.createRoot(document.getElementById("root")!);
const migrationMode = getOriginMigrationMode(window.location);

if (migrationMode) {
  // Migration must load without importing App: App begins the ~290 MB model
  // cache preload at module scope, which would compete with the origin copy.
  root.render(<MigrationScreen mode={migrationMode} />);
} else if (isKaraokeSurface(window.location)) {
  // Karaoke Boy: /karaoke on this host, or a karaoke.* host root
  // (including karaoke.boy.dev).
  // Also must not import App — Karaoke only pulls the separation model in
  // when a new song actually needs splitting.
  void import("./karaoke/KaraokeApp").then(({ default: KaraokeApp }) => {
    root.render(
      <React.StrictMode>
        <KaraokeApp />
      </React.StrictMode>,
    );
  });
} else {
  void import("./App").then(({ default: App }) => {
    root.render(
      <React.StrictMode>
        <App />
      </React.StrictMode>,
    );
  });
}
