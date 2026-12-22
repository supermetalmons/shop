import type { MintSelectionConfig } from '../../shared/deploymentCore.ts';
import type {
  DeploymentManifest,
  DeploymentMediaMapConfig,
  DeploymentRegistryDrop,
} from '../../shared/deploymentRegistry.ts';

export type MediaMapConfigSerialized = DeploymentMediaMapConfig;

export type FigureMediaConfigSerialized = MediaMapConfigSerialized;
export type BoxMediaConfigSerialized = MediaMapConfigSerialized;
export type MintSelectionConfigSerialized = MintSelectionConfig;

export type DeploymentDropConfigSerialized = DeploymentRegistryDrop;

export type DeploymentDropRegistry = DeploymentManifest & { sourceContent: string };
