import { treeMesh, type TreeSettings } from "./tree";
self.onmessage = (
  event: MessageEvent<{
    settings: TreeSettings;
    seed: number;
    compact: boolean;
  }>,
) => {
  const { settings, seed, compact } = event.data;
  const mesh = treeMesh(settings, seed, compact);
  self.postMessage(mesh, { transfer: [mesh.buffer] });
};
