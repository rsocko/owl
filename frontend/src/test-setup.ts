import '@testing-library/jest-dom/vitest';

const localStorageValues = new Map<string, string>();
const testLocalStorage: Storage = {
  get length() {
    return localStorageValues.size;
  },
  clear: () => localStorageValues.clear(),
  getItem: (key) => localStorageValues.get(String(key)) ?? null,
  key: (index) => Array.from(localStorageValues.keys())[index] ?? null,
  removeItem: (key) => localStorageValues.delete(String(key)),
  setItem: (key, value) => localStorageValues.set(String(key), String(value)),
};

Object.defineProperty(window, 'localStorage', { configurable: true, value: testLocalStorage });
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: testLocalStorage });

// jsdom does not implement browser object URLs used by the PDF viewer.
if (!URL.createObjectURL) {
  URL.createObjectURL = () => 'blob:test-preview';
  URL.revokeObjectURL = () => {};
}
