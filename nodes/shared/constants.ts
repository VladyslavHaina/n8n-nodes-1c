export const TIMEOUT_DATA_MS = 60000;
export const TIMEOUT_VIRTUAL_MS = 180000;
export const TIMEOUT_METADATA_MS = 180000;
export const TIMEOUT_TOOL_MS = 30000;
export const MAX_BYTES_DATA = 32 * 1024 * 1024;
export const MAX_BYTES_METADATA = 96 * 1024 * 1024;
export const MAX_BYTES_TOOL = 4 * 1024 * 1024;
export const HS_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
export const RETRY_MAX_ATTEMPTS = 3;
export const TOOL_RETRY_MAX_ATTEMPTS = 2;
export const RETRY_DELAYS_MS: readonly number[] = [1000, 3000];
export const BUSY_FIRST_DELAY_MS = 100;
// The pauses before a write that met the lock of another user is sent again.
export const LOCKED_DELAYS_MS: readonly number[] = [300, 1000, 2000];
export const RETRY_AFTER_MAX_MS = 10000;
export const MAX_PARALLEL_PER_CREDENTIAL = 2;
export const PAGE_SIZE = 500;
export const MAX_PAGE_SIZE = 5000;
export const PAGE_BYTES = 16 * 1024 * 1024;
export const PAGE_MS = 15000;
export const MAX_LIST_BYTES = 200 * 1024 * 1024;
export const MAX_LIMIT = 1000;
export const MAX_TOTAL_ROWS = 100000;
export const TOOL_DEFAULT_LIMIT = 10;
export const TOOL_MAX_LIMIT = 50;
export const PRODUCT_MAX_LIMIT = 10;
export const MAX_ACCOUNTS = 20;
export const MAX_OR_VALUES = 10;
export const MAX_SEARCH_WORDS = 4;
export const MAX_LITERAL_LENGTH = 1000;
export const TOOL_MAX_LITERAL_LENGTH = 200;
export const MAX_RAW_FILTER_LENGTH = 4000;
export const MIN_SEARCH_LENGTH = 2;
export const TOOL_MIN_SEARCH_LENGTH = 3;
export const MAX_SEARCH_LENGTH = 100;
export const MAX_PATH_SEGMENT_CHARS = 250;
export const TOOL_MAX_TEXT_LENGTH = 200;
export const TOOL_MAX_NAME_LENGTH = 120;
export const TOOL_MAX_OUTPUT_CHARS = 16000;
export const MAX_SANITIZE_CHARS = 64 * 1024;
export const METADATA_TTL_MS = 3600000;
export const METADATA_CACHE_ENTRIES = 4;
export const MANUAL_SAMPLE = 5;
export const POLL_MAX_ROWS = 10000;
export const SEEN_MAX = 20000;
export const COOKIE_NAME = 'PDV1C';
export const EXCHANGE_FILE_LIMIT = 8388608;
export const EXCHANGE_MIN_PASSWORD = 20;
export const EXCHANGE_MAX_FILE_BYTES = 128 * 1024 * 1024;
export const EXCHANGE_MAX_SESSION_BYTES = 256 * 1024 * 1024;
export const EXCHANGE_MAX_TOTAL_BYTES = 512 * 1024 * 1024;
export const MAX_SESSIONS = 4;
export const SESSION_IDLE_MS = 1800000;
export const LOGIN_FAILURES_MAX = 10;
export const LOGIN_LOCK_MS = 900000;
export const LOGIN_FAILURES_MAP_MAX = 10000;
export const LOGIN_NAMES_PER_ADDRESS = 10;
export const LOGIN_KNOWN_MAX = 64;
export const SUPPORTED_VERSIONS: readonly string[] = [
	'2.03',
	'2.04',
	'2.05',
	'2.06',
	'2.07',
	'2.08',
	'2.09',
	'2.10',
];
export const CML_MAX_ITEMS = 500000;
export const CML_MAX_DESCRIPTION = 10000;
