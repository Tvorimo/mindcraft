# Using Mindcraft

Mindcraft connects Minecraft Java bots to a server and uses configured models to converse and perform supported actions. Their abilities depend on the enabled commands, server, version, permissions, configuration and model; they are not guaranteed to understand or perform arbitrary requests. See the [project README](README.md), [FAQ](FAQ.md), and [schematic user guide](schematics/USER_GUIDE.md).

## Getting started safely

Follow the installation and startup instructions in the [README](README.md), configure the server address and bot profiles, and provision model credentials privately. Never publish keys or bot histories. Source changes in a Docker deployment require rebuilding and recreating the image. Check server permissions and logs locally.

The supplied configuration uses offline bot authentication and disables insecure generated-code execution. Name-based chat restrictions are not identity authentication: on an offline or improperly configured server, names may be spoofed. Configure chat recipient restrictions and ensure identities are authenticated by the server or proxy. Insecure generated-code execution is powerful and risky; enable it only by deliberate operator opt-in and never merely to build schematics. Do not expose privileged bots to untrusted players; server authentication and access controls are essential.

## Schematics

The bot can list compatible versioned assets and attempt constrained Creative-mode schematic builds. Builds may fail for unsupported blocks, missing permissions, unsafe terrain, unavailable chunks or unsupported protocol behavior; confirmed partial edits are not rolled back. Images are not automatically converted or understood by the in-game bot. For exact selectors, modes, continuation and examples see the [schematic user guide](schematics/USER_GUIDE.md). Image-capable coding agents have a separate [screenshot workflow](schematics/screenshots/README.md).
