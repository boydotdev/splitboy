import { useEffect, useState } from "react";
import {
  canonicalDestination,
  inspectMigrationSource,
  migrateToCanonicalOrigin,
  runMigrationTarget,
  wasOriginMigrated,
  type MigrationInventory,
  type OriginMigrationMode,
} from "./originMigration";

interface OriginMigrationProps {
  mode: OriginMigrationMode;
}

const EMPTY_INVENTORY: MigrationInventory = {
  total: 0,
  histories: 0,
  stems: 0,
  resumableWork: 0,
  modelCached: false,
};

export default function MigrationScreen({ mode }: OriginMigrationProps) {
  const [inventory, setInventory] = useState<MigrationInventory>(EMPTY_INVENTORY);
  const [checking, setChecking] = useState(mode === "source");
  const [moving, setMoving] = useState(false);
  const [message, setMessage] = useState(
    mode === "target" ? "Connecting to app.splitboy.com…" : "Reading this browser’s local workspace…",
  );
  const [error, setError] = useState<string | null>(null);
  const [completed, setCompleted] = useState(0);

  useEffect(() => {
    if (mode === "target") return runMigrationTarget(setMessage);
    if (wasOriginMigrated()) {
      window.location.replace(canonicalDestination(window.location));
      return;
    }
    void inspectMigrationSource()
      .then((found) => {
        if (found.total === 0) {
          window.location.replace(canonicalDestination(window.location));
          return;
        }
        setInventory(found);
        setChecking(false);
        setMessage("Your local Splitboy workspace is ready to move.");
      })
      .catch((cause) => {
        setChecking(false);
        setError(cause instanceof Error ? cause.message : "Could not inspect browser storage");
      });
  }, [mode]);

  const beginMigration = () => {
    setMoving(true);
    setError(null);
    setMessage("Opening a direct local bridge to split.boy.dev…");
    void migrateToCanonicalOrigin(inventory, (progress) => {
      setCompleted(progress.completed);
      setMessage(progress.message);
    }).catch((cause) => {
      setMoving(false);
      setError(cause instanceof Error ? cause.message : "Migration did not finish");
    });
  };

  const percent = inventory.total > 0 ? Math.round((completed / inventory.total) * 100) : 0;

  return (
    <main className="migration-shell">
      <div className="migration-orbit" aria-hidden="true"><span /><span /><span /></div>
      <section className="migration-card" aria-live="polite">
        <div className="migration-wordmark"><i /> SPLITBOY <span>NEW HOME</span></div>
        <p className="migration-kicker">APP.SPLITBOY.COM → SPLIT.BOY.DEV</p>
        <h1>{mode === "target" ? "Moving the crate." : "Same splits. Better address."}</h1>
        <p className="migration-intro">
          {mode === "target"
            ? "Keep this small window open. Your browser is copying its workspace directly between the two local origins."
            : "Splitboy now lives at split.boy.dev. Before you go, we’ll copy this browser’s saved work across without uploading a byte."}
        </p>

        {mode === "source" && !checking && (
          <div className="migration-ledger">
            <div><strong>{inventory.histories}</strong><span>saved split{inventory.histories === 1 ? "" : "s"}</span></div>
            <div><strong>{inventory.stems}</strong><span>stem blob{inventory.stems === 1 ? "" : "s"}</span></div>
            <div><strong>{inventory.resumableWork}</strong><span>resume checkpoint{inventory.resumableWork === 1 ? "" : "s"}</span></div>
            <div><strong>{inventory.modelCached ? "YES" : "—"}</strong><span>model cache</span></div>
          </div>
        )}

        <div className="migration-status">
          <span>{error ? "PAUSED" : moving ? `${percent}%` : checking ? "CHECK" : "READY"}</span>
          <p>{error ?? message}</p>
        </div>

        {moving && <div className="migration-progress"><i style={{ width: `${percent}%` }} /></div>}

        {mode === "source" && !checking && !moving && (
          <button type="button" onClick={beginMigration}>
            Move local workspace <span>↗</span>
          </button>
        )}

        <p className="migration-footnote">
          Local-only transfer · old copy retained · paths and links preserved
        </p>
      </section>
    </main>
  );
}
