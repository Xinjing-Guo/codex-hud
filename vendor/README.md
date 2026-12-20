Portions of [Claude HUD](https://github.com/jarrodwatts/claude-hud) 0.23.0 by Jarrod Watts.
The MIT license is in LICENSE. Source archive SHA-256
`f3a6821178f199bb105b2136717290df4e7c93ee6c5015077bd2e0b8a08b84f1`.
Only the rendering, configuration, telemetry helpers and collector are included.
The Codex adapter owns session discovery, events, settings, and the MCP transport.
It does not launch the Claude collector entry point or use Claude credentials.
Local changes adapt the product labels, model and plan, unavailable data, bar direction,
fractional units, compact error indicators and CJK widths to Codex.
