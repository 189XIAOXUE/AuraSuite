/** 控制台渲染层可用的 API 声明 */
interface AuraTargetStatus {
  running: boolean;
  injected: boolean;
  aikari: { status: string; version: string };
}

interface AuraFeatureState {
  id: string;
  value: unknown;
  missing: boolean;
  enabled: boolean;
  missingRequires: string[];
}

interface AuraFeature {
  id: string;
  category: string;
  categoryName: string;
  name: string;
  description: string;
  type: string;
  defaultValue: unknown;
  path: string;
  requires?: string[];
  restart?: boolean;
  reload?: boolean;
  impl: string;
  module?: string;
  templates?: string[];
  templateLabels?: string[];
  tip?: string;
  source?: "local" | "aikari";
  state: AuraFeatureState;
}

interface AuraCategory {
  id: string;
  name: string;
  order: number;
  features: AuraFeature[];
}

interface AuraManifest {
  version: string;
  categories: AuraCategory[];
  features: AuraFeature[];
}

interface AuraSuiteRendererApi {
  version: string;
  getTargetStatus(): Promise<AuraTargetStatus>;
  getManifest(): Promise<AuraManifest>;
  setFeature(id: string, value: boolean): Promise<boolean>;
}

declare global {
  interface Window {
    aurasuite: AuraSuiteRendererApi;
  }
}

export {};
