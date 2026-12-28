export function checkReleaseImports(root: string): void;

export function snapshotReleaseSource(root: string): Disposable & {
  path: string;
  verify(): void;
};
