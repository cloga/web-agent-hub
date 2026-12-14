export const receiptTest = 'work-order-quotes.test.js';
export const quoteFixture = 'api/test/fixtures/work-order-quotes.json';

// The suite uses Node built-ins, two local modules and fixed snippets read as
// text from sessions.js. A behavior change in these inputs needs a new audit.
export const audited = new Map([
  [`api/test/${receiptTest}`, '8ae998c1690f0771c74210531832d46e8941053879d4f9b6a03a98490750139f'],
  ['api/src/lib/anomalyInbox.js', '7de82ab71677a41e4e82c853ce0152686b860b845701511900f3603b7e86e398'],
  ['api/src/lib/protocol.js', 'd71e539713e76f2be621aea7b4c3d8847f0f2cf8c4c64065787d0464e7dbab3e'],
  ['api/src/functions/sessions.js', 'c81330dd3179869e7d1242c3897d2c84331012ffd0611a808afc80e47ef9e1f7'],
]);
