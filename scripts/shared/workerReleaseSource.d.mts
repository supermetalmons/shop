export function snapshotReleaseSource(root: string): Disposable & {
  path: string;
  verify(): void;
};
