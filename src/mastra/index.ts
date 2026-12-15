import { Mastra } from '@mastra/core/mastra';
import { LibSQLStore } from '@mastra/libsql';
import { DuckDBStore } from '@mastra/duckdb';
import { MastraCompositeStore } from '@mastra/core/storage';
import {
  MastraStorageExporter,
  MastraPlatformExporter,
  Observability,
  SensitiveDataFilter,
} from '@mastra/observability';
import { agent } from './agents/agent';
import { factoryLogger } from './logger';
import { OmitFileData } from './observability';
import { localAgent } from './agents/local-agent';
import { mrReviewer } from './agents/mr-reviewer';
import { referenceViewer } from './agents/reference-viewer';
import { securityAuditor } from './agents/security-auditor';
import { siteBuilder } from './agents/site-builder';
import { siteManager } from './agents/site-manager';
import { sitePlanner } from './agents/site-planner';
import { SimpleAuth } from '@mastra/core/server';
import { ADMIN_PAGE_PATH, feedbackAdminRoutes } from './admin/feedback-admin';
import { TriageStore } from './admin/triage-store';
import { loadAdminConfig, loadLoginConfig } from './auth/config';
import { KeyStore, keyStorePath } from './auth/key-store';
import { FactoryAuthProvider } from './auth/provider';
import { RevokedSessions } from './auth/revocations';
import { configureUserKeys } from './factory/user-keys';
import { conversationRoutes } from './conversations/routes';
import { feedbackRoute } from './feedback/route';
import { hostsFor, localGuard, localOrigins } from './gateway/local-guard';
import { listenAddresses } from './gateway/listen-addresses';
import { profileStore } from './factory/user-profile';
import { findUiDir, startGateway } from './gateway/server';
import { assertOllamaReady } from './ollama';
import { startScheduleTool, stopScheduleTool } from './tools/schedule-tools';
import { createSiteWorkflow } from './workflows/create-site';
import { iterateSiteWorkflow } from './workflows/iterate-site';
import { reviewMergeRequestWorkflow } from './workflows/review-merge-request';
import { updateSiteWorkflow } from './workflows/update-site';

await assertOllamaReady();

// Two servers in one process:
// - Mastra (API and, in development, Studio) on localhost only, never reachable
//   from the network.
// - The gateway (src/mastra/gateway): the chat app, sign-in and settings, and an
//   allowlist of API calls forwarded to Mastra. With sign-in it listens on the
//   network at FACTORY_PUBLIC_URL; without, on localhost only.
const login = loadLoginConfig();
const admin = loadAdminConfig();
const keyStore = login ? new KeyStore(keyStorePath(), login.keyStoreKey) : null;
const revokedSessions = login ? new RevokedSessions(RevokedSessions.defaultPath()) : undefined;
configureUserKeys(login && keyStore ? { store: keyStore, settingsUrl: `${login.publicUrl}/factory/settings` } : null);

const apiPort = Number(process.env.FACTORY_API_PORT?.trim() || 4111);
const gatewayPort = login ? Number(new URL(login.publicUrl).port || 80) : Number(process.env.FACTORY_UI_PORT?.trim() || 4000);
if (gatewayPort === apiPort) {
  throw new Error(`FACTORY_PUBLIC_URL uses port ${apiPort}, which the internal Mastra server needs. Use another port, e.g. :4000.`);
}
// With sign-in: only the addresses in FACTORY_PUBLIC_URL, never every network. Without: this machine only.
const listen = login ? await listenAddresses(login.publicUrls) : { addresses: ['127.0.0.1'], skipped: [] };
for (const reason of listen.skipped) console.warn(`[software-factory] Not listening on ${reason}. Fix FACTORY_PUBLIC_URL, or restart once the network is up.`);
if (!listen.addresses.length) {
  throw new Error('None of the FACTORY_PUBLIC_URL addresses belongs to this machine, so the chat app has nowhere to listen. Check the addresses (and that Tailscale is connected).');
}
startGateway({
  login,
  keyStore,
  revoked: revokedSessions,
  // Resolved per request: the Site Manager's memory gets its storage when Mastra starts.
  profiles: profileStore(() => siteManager.getMemory()),
  mastraUrl: `http://localhost:${apiPort}`,
  uiDir: findUiDir(),
  // Single-user mode is reached as localhost or 127.0.0.1; with sign-in only at the public URL.
  allowedOrigins: login ? login.publicUrls : [`http://localhost:${gatewayPort}`, `http://127.0.0.1:${gatewayPort}`],
  hosts: listen.addresses,
  port: gatewayPort,
});
console.info(
  login
    ? `[software-factory] Sign-in with GitLab: ON. Open ${login.publicUrls.join(' or ')} (Mastra API on localhost:${apiPort} only)`
    : `[software-factory] Sign-in: OFF (DISABLE_AUTH=true, single-user). Open http://localhost:${gatewayPort} (this machine only)`,
);
if (login) {
  console.info(
    admin
      ? `[software-factory] Studio (admin, this machine only): http://localhost:${apiPort}, sign in with FACTORY_ADMIN_TOKEN`
      : '[software-factory] Studio is locked: set FACTORY_ADMIN_TOKEN to use it on this machine',
  );
}
if (admin) console.info(`[software-factory] Feedback review (admin, this machine only): http://localhost:${apiPort}${ADMIN_PAGE_PATH}`);

export const mastra = new Mastra({
  bundler: {
    externals: ['@duckdb/node-bindings', 'playwright', 'playwright-core'],
  },
  server: {
    // Only this machine (and the gateway) can reach the Mastra API.
    host: 'localhost',
    port: apiPort,
    // Listening on localhost isn't enough: a web page open in a browser on this
    // machine could still call it (by default Mastra allows any origin, and
    // without sign-in there's no auth). Only Studio's own origin may use it from
    // a browser, cross-site requests are refused, and only localhost names are
    // answered (DNS rebinding). The gateway calls it server-side, without Origin.
    cors: { origin: localOrigins(apiPort), credentials: false },
    middleware: [localGuard({ allowedHosts: hostsFor(localOrigins(apiPort)), allowedOrigins: localOrigins(apiPort) })],
    // With sign-in, requests must carry a session the gateway forwards; this
    // identifies whose keys and conversations a request uses. Signed-out
    // sessions are refused here as well as at the gateway.
    ...(login ? { auth: new FactoryAuthProvider(login.sessionKey, revokedSessions) } : {}),
    apiRoutes: [
      feedbackRoute({ signInRequired: Boolean(login) }),
      // The chat app's conversations
      ...conversationRoutes({ signInRequired: Boolean(login) }),
      // Feedback review for admins (this machine only, locked with FACTORY_ADMIN_TOKEN).
      ...(admin
        ? feedbackAdminRoutes({
            admin,
            triage: new TriageStore(TriageStore.defaultPath()),
            allowedOrigins: localOrigins(apiPort),
            allowedHosts: hostsFor(localOrigins(apiPort)),
          })
        : []),
    ],
  },
  // Studio (localhost only) has its own sign-in: the admin token. Studio sends
  // `x-mastra-client-type: studio` and is checked against this; everything else,
  // including the gateway, is checked against server.auth.
  ...(login && admin
    ? { studio: { auth: new SimpleAuth({ tokens: { [admin.token]: { id: admin.userId, name: 'Factory admin' } } }) } }
    : {}),
  agents: { agent, localAgent, siteManager, sitePlanner, siteBuilder, securityAuditor, mrReviewer, referenceViewer },
  workflows: {
    createSite: createSiteWorkflow,
    updateSite: updateSiteWorkflow,
    iterateSite: iterateSiteWorkflow,
    reviewMergeRequest: reviewMergeRequestWorkflow,
  },
  tools: { startScheduleTool, stopScheduleTool },
  storage: new MastraCompositeStore({
    id: 'composite-storage',
    default: new LibSQLStore({
      id: 'mastra-storage',
      url: process.env.TURSO_DATABASE_URL || 'file:./mastra.db',
      authToken: process.env.TURSO_AUTH_TOKEN || undefined,
    }),
    domains: {
      observability: await new DuckDBStore().getStore('observability'),
    },
  }),
  // Expected model errors (a person's Anthropic account out of credit) are warnings, not errors.
  logger: factoryLogger(),
  observability: new Observability({
    configs: {
      default: {
        serviceName: 'mastra',
        exporters: [new MastraStorageExporter(), new MastraPlatformExporter()],
        // Image data first (it's most of the bulk), then secrets.
        spanOutputProcessors: [new OmitFileData(), new SensitiveDataFilter()],
      },
    },
  }),
});
