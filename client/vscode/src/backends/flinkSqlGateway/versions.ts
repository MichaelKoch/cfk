import { ApiVersionError } from '../../core/errors';

export type GwApiVersion = 'v1' | 'v2' | 'v3' | 'v4';

/** Known REST API versions, ascending (SqlGatewayRestAPIVersion: V1 Flink 1.16, V2 1.17, V3 1.20, V4 2.0). */
export const KNOWN_VERSIONS: readonly GwApiVersion[] = ['v1', 'v2', 'v3', 'v4'];

export interface GwFeatures {
  /** fetchResults requires the rowFormat query parameter (V2+). */
  rowFormatParam: boolean;
  /** POST /sessions/{h}/configure-session (V2+). */
  configureSession: boolean;
  /** GET /sessions/{h}/complete-statement (V2+). */
  completeStatement: boolean;
}

export function featuresFor(v: GwApiVersion): GwFeatures {
  const n = KNOWN_VERSIONS.indexOf(v) + 1;
  return { rowFormatParam: n >= 2, configureSession: n >= 2, completeStatement: n >= 2 };
}

/**
 * Picks the API version: the requested one if the server offers it, otherwise (auto) the highest
 * version both sides know. Server versions come from GET /api_versions, e.g. ["V1","V2","V3"].
 */
export function chooseVersion(serverVersions: string[], requested: GwApiVersion | 'auto' = 'auto'): GwApiVersion {
  const offered = new Set(serverVersions.map((v) => v.toLowerCase()));
  if (requested !== 'auto') {
    if (!offered.has(requested)) {
      throw new ApiVersionError(
        `Der SQL Gateway unterstützt die konfigurierte API-Version ${requested} nicht (angeboten: ${serverVersions.join(', ') || 'keine'}).`,
      );
    }
    return requested;
  }
  for (let i = KNOWN_VERSIONS.length - 1; i >= 0; i--) {
    if (offered.has(KNOWN_VERSIONS[i])) {
      return KNOWN_VERSIONS[i];
    }
  }
  throw new ApiVersionError(
    `Keine unterstützte SQL-Gateway-API-Version gefunden (angeboten: ${serverVersions.join(', ') || 'keine'}; unterstützt: ${KNOWN_VERSIONS.join(', ')}).`,
  );
}

export interface FlinkVersion {
  major: number;
  minor: number;
  patch: number;
}

export function parseFlinkVersion(v: string | undefined): FlinkVersion | undefined {
  const m = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(v ?? '');
  return m ? { major: +m[1], minor: +m[2], patch: m[3] ? +m[3] : 0 } : undefined;
}

export function atLeast(v: FlinkVersion | undefined, major: number, minor: number): boolean {
  return !!v && (v.major > major || (v.major === major && v.minor >= minor));
}

export interface SqlDialectFeatures {
  /** SHOW DATABASES FROM <catalog> (Flink 1.19+); otherwise USE CATALOG + SHOW DATABASES. */
  showDatabasesFrom: boolean;
}

/** SQL syntax differences between Flink versions (unknown version: conservative). */
export function sqlFeaturesFor(v: FlinkVersion | undefined): SqlDialectFeatures {
  return { showDatabasesFrom: atLeast(v, 1, 19) };
}
