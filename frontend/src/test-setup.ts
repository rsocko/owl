import '@testing-library/jest-dom/vitest';

// jsdom does not implement browser object URLs used by the PDF viewer.
if (!URL.createObjectURL) {
  URL.createObjectURL = () => 'blob:test-preview';
  URL.revokeObjectURL = () => {};
}
