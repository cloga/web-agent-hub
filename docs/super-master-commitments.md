# Super Master commitments (L2, #66)

The global ledger has a separate Commitments tab. A member can mark a persisted human message and register one or more items without dispatching. Super Master can save a structured proposal during the current turn and read back its stable receipt before replying; only the member confirms it. Confirmation records intent to track, not permission to execute. The record is not prompt memory.

Identity is member + source session + source message + stable item key. Retries converge on the first write; separate keys in the same message remain separate. The existing Sessions table holds the ledger in a dedicated member partition, using conditional per-item writes. Lists are paged and revalidate the source and linked work-order ACLs. No polling, chat sweep, scheduler, or new service is needed.

Linking an existing order is a pointer only: its existing follow-up hook, ACLs and dispatch gate remain authoritative (#54). Completion is a separate member action requiring evidence for each declared criterion. A linked order must also have a current accepted delivery; a wake, PR, partial result or child order never closes the commitment. Deployment evidence is a member-attested reference, not inferred from a merge. Deferral requires a reason and check condition/date; cancellation retains its reason.

First regression: register a proposed collaboration improvement in session A, retry in parallel, register a second item on the same message, then read the first item from session B. Bind a real test order and attempt closure while partial; retain it until acceptance and all evidence are present. Retract source/order access and inject a write failure to confirm the ledger cannot disclose revoked contents or fabricate a receipt.
