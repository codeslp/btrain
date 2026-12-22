export const example = {
  "src/delivery.js": "// transport\nexport function retryDelivery() { return sendAgain() }\n",
  "src/provider.js": "export function retryProvider() { return reconnect() }",
  "test/delivery.test.js": "test('delivery retry', retryDelivery)",
  "test/private.js": "function renameMe() {}",
  "docs/guide.md": "Where is a missed delivery retried?",
  ".env": "retryDelivery private marker",
  ".claude/collab/private.md": "retryDelivery private marker",
}
