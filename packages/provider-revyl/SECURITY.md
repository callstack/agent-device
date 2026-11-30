# Revyl artifact storage boundary

The operator selects each admitted artifact origin through `REVYL_ARTIFACT_ORIGINS` or the
plugin's `artifactOrigins` option. Do not derive this policy from a Revyl response.

The network stack resolves the configured host when the upload starts. The host can resolve
differently after admission. The operator must trust the configured origin's DNS and TLS identity.

The presigned PUT writes the first build byte only after the returned URL's origin matches the
configured set. The worker receives the download URL only after the same check.

| Case | Result |
| --- | --- |
| Returned HTTPS URL has an exact configured origin | Accept |
| Returned loopback HTTP URL exactly matches the configured origin and `REVYL_API_URL` | Accept for a local backend |
| No artifact origin is configured | Refuse before the PUT |
| Returned URL has another scheme, origin, credentials, or non-loopback literal IP host | Refuse before the PUT |
| Configured value has a path, query, fragment, credentials, cleartext non-loopback scheme, or non-loopback literal IP host | Refuse when the client is built |
| Upload response redirects | Refuse the redirect |
