# Bundled desktop bridge helpers

These four Python standard-library modules originate from a snapshot of
Ogion's FBT desktop transport and metadata helpers. `provenance.json` records
their original source paths, source commit, and SHA-256 hashes. For a locally
modified module, `localPatch.sha256` records its current bytes separately. No binary,
credential, private configuration, retry watcher, or FBT runtime is included.

Pocket imports the transport and validation helpers from this directory when
no explicit bridge module path is configured. Metadata helper discovery is
independent from IPC discovery; it does not infer a sibling FBT checkout.

`app_ipc.py` includes a local compatibility patch accepting only integer
snapshot stream versions 11 and 13. The version 13 native descriptor retains
the owner, target, local host, snapshot identity, and consumed state envelope;
the patch leaves those guards and outgoing RPC versions intact. Unrecognized
versions, booleans, floats, and strings remain unsupported. The other three
modules retain their original source bytes, including the state/history
contracts. Focused synthetic socket tests exercise the production Pocket
caller with the bundled modules and preserve framing, response ownership,
and unknown dispatch result checks.

Pocket's existing entry points enforce operation allowlists, original-owner
binding, receipt identity, and unknown-result protection. Importing a module
does not connect to Codex or start a model. The source files should first be
updated with provenance and focused protocol verification before changing them.

See the repository's [LICENSE](../../LICENSE) and this directory's provenance
record. The snapshot does not include or grant rights to Codex binaries or
unrelated third-party source.
