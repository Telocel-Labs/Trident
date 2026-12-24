# Changelog

All notable changes to `@trident-indexer/react` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
See `sdk/typescript/CHANGELOG.md` for the shared versioning/release process
this package follows.

## [Unreleased]

### Added

- `useContractMetadata(contractId)` — fetches SEP-41 token metadata via the
  TypeScript SDK's `getTokenMetadata`, following the same
  fetch-on-mount/refresh-on-change pattern as `useContractEvents`, with the
  `isLoading` semantics fixed by issue #955 (issue #1019).
