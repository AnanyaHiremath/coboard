// CoBoard — Public Supabase Client Configuration
// Safe for browser use when Row Level Security (RLS) is enabled in supabase/schema.sql.
// NEVER put a `sb_secret_...` or `service_role` key in this file!

window.COBOARD_CONFIG = Object.freeze({
    SUPABASE_URL: "https://ukvgmhiceoriwrpamwuj.supabase.co",
    SUPABASE_PUBLISHABLE_KEY: "sb_publishable__vMRU5w5sMRTVZixpmXEOg_YPtlFGhC",
    PRESENCE_CHANNEL: "coboard:presence",
    HEARTBEAT_INTERVAL_MS: 25000,
    ONLINE_WINDOW_MS: 75000
});
