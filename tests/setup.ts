import { createRequire } from 'node:module';

import '@testing-library/jest-dom';

// Node 22+ defines its own `localStorage` and `sessionStorage` globals: getters
// that yield undefined unless node runs with --localstorage-file. Vitest's jsdom
// environment leaves a global that already exists alone, so under those Node
// versions `window.localStorage` is undefined in every test. Take jsdom's own
// Storage for the test origin instead.
if (typeof window !== 'undefined' && typeof window.localStorage === 'undefined') {
  const { JSDOM } = createRequire(import.meta.url)('jsdom');
  const dom = new JSDOM('', { url: window.location.href });
  // `Storage` too, so a test that spies on Storage.prototype reaches these.
  for (const key of ['Storage', 'localStorage', 'sessionStorage'] as const) {
    Object.defineProperty(globalThis, key, { configurable: true, enumerable: true, writable: true, value: dom.window[key] });
  }
}

// Mock toast notifications globally to avoid side effects in tests
vi.mock('sonner', () => ({
  toast: {
    info: vi.fn(),
    success: vi.fn(),
    error: vi.fn(),
    dismiss: vi.fn(),
  },
}));

// Mock the edit limit cache to always allow edits during tests
vi.mock('@/hooks/use-edit-limit-cache', () => ({
  useEditLimitCache: () => ({ canEdit: true }),
}));


