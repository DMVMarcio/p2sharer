import { invoke, isTauri } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';

export interface BusinessWorkspaceConfig {
  version: number;
  orgId?: string;
  orgSlug: string;
  tenantUrl: string;
  apiBaseUrl: string;
  brandName?: string;
  accentColor?: string;
  logoUrl?: string;
}

export interface ResolvedBusinessBranding {
  orgSlug: string;
  brandName: string;
  accentColor: string;
  logoUrl: string | null;
  welcomeMessage: string | null;
  themeMode: 'dark' | 'light' | 'system';
}

export async function loadBusinessWorkspaceConfig(): Promise<BusinessWorkspaceConfig | null> {
  if (isTauri()) {
    try {
      const cfg = await invoke<BusinessWorkspaceConfig | null>('read_business_workspace_config');
      if (cfg && cfg.orgSlug && cfg.apiBaseUrl) return cfg;
    } catch {
      return null;
    }
  }

  if (typeof window !== 'undefined') {
    const params = new URLSearchParams(window.location.search);
    const slug = params.get('workspace')?.trim();
    if (slug) {
      const apiBase = params.get('apiBase')?.trim() || 'https://business.p2sharer.com';
      return {
        version: 1,
        orgSlug: slug,
        tenantUrl: `https://${slug}-b.p2sharer.com`,
        apiBaseUrl: apiBase.replace(/\/$/, ''),
        brandName: params.get('brandName')?.trim() || slug,
      };
    }
  }

  return null;
}

export async function resolveBusinessBranding(config: BusinessWorkspaceConfig): Promise<ResolvedBusinessBranding> {
  const fallback: ResolvedBusinessBranding = {
    orgSlug: config.orgSlug,
    brandName: config.brandName?.trim() || config.orgSlug,
    accentColor: config.accentColor?.trim() || '#6c7bff',
    logoUrl: config.logoUrl?.trim() || null,
    welcomeMessage: null,
    themeMode: 'dark',
  };

  try {
    const host = new URL(config.tenantUrl).host;
    const base = config.apiBaseUrl.replace(/\/$/, '');
    const res = await fetch(`${base}/api/v1/tenant/resolve?host=${encodeURIComponent(host)}`);
    if (!res.ok) return fallback;
    const json = (await res.json()) as {
      data?: {
        matched?: boolean;
        orgSlug?: string;
        orgName?: string;
        divisionName?: string;
        branding?: {
          appName?: string;
          logoUrl?: string;
          accentColor?: string;
          themeMode?: 'dark' | 'light' | 'system';
          welcomeMessage?: string;
        };
      };
    };
    const d = json.data;
    if (!d?.matched) return fallback;
    const b = d.branding ?? {};
    return {
      orgSlug: d.orgSlug || fallback.orgSlug,
      brandName: b.appName?.trim() || d.divisionName || d.orgName || fallback.brandName,
      accentColor: b.accentColor?.trim() || fallback.accentColor,
      logoUrl: b.logoUrl?.trim() || fallback.logoUrl,
      welcomeMessage: b.welcomeMessage?.trim() || null,
      themeMode: b.themeMode || 'dark',
    };
  } catch {
    return fallback;
  }
}

export async function applyNativeBusinessBrand(branding: ResolvedBusinessBranding): Promise<void> {
  document.title = branding.brandName;
  document.documentElement.style.setProperty('--accent', branding.accentColor);
  document.documentElement.style.setProperty('--accent-color', branding.accentColor);

  if (!isTauri()) return;
  try {
    await getCurrentWindow().setTitle(branding.brandName);
  } catch {
    // Non-fatal
  }

  if (branding.logoUrl) {
    try {
      const res = await fetch(branding.logoUrl);
      if (res.ok) {
        const bytes = Array.from(new Uint8Array(await res.arrayBuffer()));
        await invoke('apply_window_brand_icon', { iconBytes: bytes });
      }
    } catch {
      // Non-fatal: keep default icon if remote logo fails to decode
    }
  }
}
