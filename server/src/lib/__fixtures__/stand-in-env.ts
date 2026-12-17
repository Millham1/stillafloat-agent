// Imported first by a route test that loads its routers statically: the database address and key are read when the modules load. The address is no real host;
// the test's fetch sends it to its in-memory stand-in.
export const STAND_IN = "http://stand-in.test";
Object.assign(process.env, { SUPABASE_URL: STAND_IN, SUPABASE_SERVICE_KEY: "test-service-key", AGENT_APPROVAL_TOKEN: "test-agent-token", OPS_MANAGER_URL: STAND_IN, IDEAS_API_KEY: "test-ideas-key", PUBLIC_URL: "https://dev.example.test", DISABLE_NOTIFY_EMAIL: "1", GROUP_PII_KEY: "ab".repeat(32), GROUP_FORMS_MAIL_ALLOW: "ann@example.test" });
