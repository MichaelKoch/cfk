import { AuthProvider, type SecretStore } from '../core/auth';
import type { SqlBackend } from '../core/backend';
import type { ConnectionConfig } from '../core/config';
import { InvalidConfigurationError } from '../core/errors';
import { HttpClient, NodeHttpTransport, type HttpTransport } from '../core/http';
import type { Logger } from '../core/logger';
import type { Clock } from '../core/polling';
import type { Redactor } from '../core/redact';
import { CMF_API_PREFIX } from './cmf/api';
import { CmfRestSqlBackend } from './cmf/backend';
import { mapCmfHttpError } from './cmf/mapping';
import { FlinkSqlGatewayBackend } from './flinkSqlGateway/backend';
import { mapGatewayHttpError } from './flinkSqlGateway/mapping';

export interface BackendFactoryDeps {
  secrets: SecretStore;
  redactor: Redactor;
  logger: Logger;
  clock?: Clock;
  /** Override the HTTP transport (tests); default is node:http(s) with the connection's TLS options. */
  transportFactory?: (config: ConnectionConfig) => HttpTransport;
}

/** Creates the SqlBackend for a validated connection. The only place that knows concrete adapters. */
export class SqlBackendFactory {
  constructor(private readonly deps: BackendFactoryDeps) {}

  create(config: ConnectionConfig): SqlBackend {
    const { secrets, redactor, logger, clock } = this.deps;
    const auth = new AuthProvider(config, secrets, redactor);
    const transport = (): HttpTransport => this.deps.transportFactory?.(config) ?? new NodeHttpTransport(config.tls);
    switch (config.backendType) {
      case 'cmf-rest-sql': {
        // baseUrl is where /cmf/api/v1 is served; tolerate a URL that already ends with the prefix.
        const baseUrl = config.baseUrl.endsWith(CMF_API_PREFIX) ? config.baseUrl.slice(0, -CMF_API_PREFIX.length) : config.baseUrl;
        const http = new HttpClient({
          baseUrl,
          timeoutMs: config.requestTimeout,
          auth,
          redactor,
          logger,
          transport: transport(),
          errorMapper: mapCmfHttpError,
        });
        return new CmfRestSqlBackend({ config, http, logger, clock });
      }
      case 'flink-sql-gateway': {
        const http = new HttpClient({
          baseUrl: config.baseUrl,
          timeoutMs: config.requestTimeout,
          auth,
          redactor,
          logger,
          transport: transport(),
          errorMapper: mapGatewayHttpError,
        });
        const restHttp = config.restApiUrl
          ? new HttpClient({ baseUrl: config.restApiUrl, timeoutMs: config.requestTimeout, auth, redactor, logger, transport: transport() })
          : undefined;
        return new FlinkSqlGatewayBackend({ config, http, restHttp, logger, clock });
      }
      default:
        throw new InvalidConfigurationError(`Unbekannter Backend-Typ: ${String((config as { backendType?: unknown }).backendType)}`);
    }
  }
}
