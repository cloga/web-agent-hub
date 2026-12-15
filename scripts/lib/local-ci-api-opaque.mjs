// Pin legacy loader behavior. Except for the mandatory tests, these stubs only
// intercept @azure/functions and forward other requests to the original loader.
export const auditedTestDigests = new Map([
  ['anomaly-inbox', '7d1905e5af99fb49d52825bd7f9e1710257a24f4994705a479962e7f9fe9c5a9'],
  ['azure-auth', 'a1607b72eb6f376a106fecf1fe30af93c042e3f98f4f731cfd9e1183d0bcda92'],
  ['chat-rendering', '8a8ebecc6fb059778819f4fe3531df3c305ba423f7f4676df4c33ea2322a862d'],
  ['critic-severity-progress', '61e9f032d3f7a8ed308435c693bc5673a873b88de0bbf6bc9e39cf0fd602206e'],
  ['decision-inbox', '7645bbdf0db106d140e169dbffc4455604674b0b36ba34c062323b0efe360c69'],
  ['export-opensource', 'aeac4700bedbf0285f889051bb53513468b0cf5c88cbc66cfc7e8bdaf3ac1b87'],
  ['github-auth', '8f1e480db05c5dd67d0ea3d63bbcff25ab0792ac39609530ab7da1728e92ef45'],
  ['group-chat', '0b0f1b005ce93302714e6cb67f5c2b8cf48cec06239423ac1b99ba3fc9612c63'],
  ['message-pagination', '59681c7e2eee09fdb8353de39ea52ad81a552c4a07923cca84e067b060c8fe58'],
  ['opensource-readiness', '12dfdbf1b5f038587bbec0b1a249af9429e5db4fb5a3514c50877f3991ee1dac'],
  ['page-context', 'b662f7618fe3591de2e9644f59cb015f92500835c43a3c1dbd29b910eda5ca76'],
  ['passkey', '58bbf618749bf6c71d038c64298cc15efc4cced2d4ca519f5bc8d77f5cc3a46a'],
  ['pubsub-command', '02f263ea13aa3be84ea90fa71ec70eab3ad51ba510d29c7057c55541e802d593'],
  ['queue-manager', '8a3593d366ef806900ecc1efb7b5366c747ddc5956d60d28523e1035ddbcd7d2'],
  ['session-favorites', 'dce87fe6faf4e953deb795202a2608956643d0e2473e9dddcb0d708f12632fdc'],
  ['session-queue-api', 'bbf8c9bbff79f51fb2077bf5b13bedca3d37813a5785bb46ee645ccf28a6ee11'],
  ['session-queue-recovery', 'c6b6e248331efa36cd456e4482d010ac16efa89859e9fb9200d0c7e2d41c3836'],
  ['store-parity', 'bbcfd55c2da590a9ff926d3d9a9d8142418974c4793b5a23394c624d76806c5d'],
  ['super-master-cadence', 'b9cc1d08cba70451f51d94dcbe2e37e0100b1d3afcfc8395a3bfde0037174654'],
  ['super-master-cross-project-ask', 'f0b7e1af81265ed38a61eeda493a3dbf597caa42884c51f4bfdff6a098a25b22'],
  ['super-master-handover', '5983fa08a15ba619db493c3686491e2bbb2106e1326e5e3a475327b58b258247'],
  ['super-master-memory', 'c9de382a0d25b3f432b7f7455ba80e974f45591851badace495c4b9eb10ea6da'],
  ['super-master-proactive', 'ab757666f20a512189b7487a6f6150a3df9e6d8451f71f7bf52e789240b2352d'],
  ['super-master-reasoning', 'cbb65b44e1dcf68c7b83f8efb6b05a7fb3098ee0bbf6e416bde05c240a5f294b'],
  ['super-master-verifier', '7b1e73b1f8df77e2ccd608979937fa0c05935036224a1fc7f8f06729bedcdd04'],
  ['super-master', '89d136fb779e6631bf3c03e1a263dc5f45b6e44588965060a7001f18518575fb'],
  ['unified-premerge', 'ff95b61b71dabc2864c8f06f0add618bdef13aba7090ce1d2027de54102573e0'],
  ['work-order-followup-pr-merge-gap', 'a5b2d348f621a024a9966c2ac518e32c1fd832790bc0ab387af82bfbbfe11f6b'],
  ['work-order-followup', '12fe5a3f3b9e6fc7c08b311e19d25fbcc61e323c5d98eb8a5bb05076d3885ca3'],
  ['work-order-quotes', '8ae998c1690f0771c74210531832d46e8941053879d4f9b6a03a98490750139f'],
  ['work-orders', '66c7d6303d327e314469b7a53c039135fe646c8a3e673a20eca2aac8fabe49cd'],
  ['zpf-autonomy-chain', 'ce43dfa8ad05490b42f34a3144937352c66df64bd46eefd480a410cca7ce65c7'],
].map(([name, sha]) => [`api/test/${name}.test.js`, sha]));

// These tests use source text, computed loads, or code outside the API graph.
export const opaqueTests = new Set([
  'chat-rendering', 'export-opensource', 'opensource-readiness', 'page-context', 'passkey', 'queue-manager',
  'session-queue-api', 'super-master', 'super-master-cross-project-ask', 'work-order-quotes',
].map((name) => `api/test/${name}.test.js`));
