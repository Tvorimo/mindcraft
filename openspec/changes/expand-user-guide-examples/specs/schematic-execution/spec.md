# Spec Delta

## ADDED Requirements

### Requirement: Scenario cookbook distinguishes supported request surfaces

The player guide SHALL group practical examples by player scenario and distinguish directly parsed requests, registered action interfaces, prompted consent replies, and model-mediated dialogue. Copy-pasteable direct examples MUST match the implemented grammar; action-only parameters MUST NOT be presented as direct chat syntax.

#### Scenario: Discover available schematics and preview survival materials
- **WHEN** a player consults the discovery and survival-material section
- **THEN** the guide provides a no-argument [!listSchematics](../../../../../src/agent/commands/queries.js:16) example, a [!previewSchematicMaterials](../../../../../src/agent/commands/actions.js:797) action example using exact pack/name and optional format, and addressed conversational equivalents clearly labeled as LLM-mediated
- **AND** it distinguishes a material requirement preview from checking actual inventory or accessible chests and does not claim the direct parser recognizes discovery or preview dialogue

#### Scenario: Format selection and orientation are separate concerns
- **WHEN** a player follows a format or orientation example
- **THEN** format is shown only on a supporting registered action interface, cardinal orientation is demonstrated on a supported build request, and the preview action is not shown accepting orientation
- **AND** directly parsed build forms do not gain format, clear-site intent, continuation-policy flags, or yes/no arguments

#### Scenario: Direct and addressed build grammar stays exact
- **WHEN** the guide presents a direct bang or addressed build request
- **THEN** bang requests use exact pack and schematic tokens, addressed requests use one exact pack/name token, and optional modes, directions, named controls, and punctuation conform to the implemented grammar
- **AND** illustrative pack/name selections are explained as values to take from the player's actual catalog rather than guaranteed installed assets

### Requirement: Placement cookbook preserves mode and consent boundaries

The player guide SHALL provide concrete use cases and supported examples for delicate, raise, balanced, grading, and destructive placement. Examples MUST preserve existing bounded behavior, settings precedence, and separate one-time clear-site and destructive consent rather than implying blanket demolition permission.

#### Scenario: Choose among all five modes
- **WHEN** a player compares placement strategies
- **THEN** each mode has a practical scenario and an explicit supported example, with delicate as the default, bounded behavior for balanced and grading, and destructive mode requiring explicit selection rather than inherited default intent
- **AND** the guide explains explicit named option precedence over local settings over built-in defaults without changing existing settings rows, accepted values, or bounds

#### Scenario: Approve or decline narrow site clearing
- **WHEN** an example requests clear-site intent through the registered action and shows a prompted yes/no exchange
- **THEN** it limits approval to the reviewed plant allowlist for the requesting player/current operation, states the 30-second expiry, and distinguishes action intent from the subsequent reply
- **AND** declining, expiry, stale consent, or interruption is not described as proceeding; balanced clearing and a clear-site yes are not described as destructive rebuild approval

#### Scenario: Destructive approval remains separate
- **WHEN** the cookbook demonstrates destructive placement
- **THEN** the player explicitly chooses destructive mode and responds to its separate one-shot approval, without suggesting another prompt's yes authorizes demolition

### Requirement: Coordinate and anchor cookbook describes the actual target

The player guide SHALL demonstrate complete finite coordinate triples including negatives, all four cardinal directions, and targeting with and without an authored [MindcraftAnchor](../../../../../schematics/USER_GUIDE.md:161). It MUST explain flooring and authored orientation without equating the target with the bot's facing.

#### Scenario: Place at an explicit coordinate triple
- **WHEN** a player follows a coordinate example
- **THEN** the example supplies x, y, and z together, includes at least one negative coordinate, and states that non-finite or incomplete triples are rejected and finite coordinates are floored once

#### Scenario: Face each cardinal direction
- **WHEN** a player follows orientation examples
- **THEN** the guide covers north, south, east, and west, identifies north as the authored/default orientation, and explains that rotation is independent of the bot's facing

#### Scenario: Compare authored anchor and unanchored targeting
- **WHEN** a player compares otherwise equivalent anchored and unanchored builds
- **THEN** the guide explains that an authored pivot targets the requested point when anchor metadata exists and otherwise the transformed grid minimum targets it, without implying runtime anchor creation or changed grid dimensions

### Requirement: Recovery cookbook preserves explicit continuation semantics

The player guide SHALL show interruption recovery and stopping using supported direct and registered action forms, including ask, allow, deny, and off continuation policies. It MUST NOT describe automatic recovery or imply that remembered selection or site safety can be bypassed by policy.

#### Scenario: Continue a remembered build explicitly
- **WHEN** a player follows deterministic recovery examples
- **THEN** the guide shows argument-free [!continueSchematic](../../../../../src/agent/commands/actions.js:960) and the exact addressed phrase Andy, continue the last schematic, explaining reuse of the saved site and selection
- **AND** Andy, continue building, if included, is labeled as model-mediated dialogue rather than a direct-parser equivalent

#### Scenario: Compare all continuation policies
- **WHEN** the guide illustrates ask, allow, deny, and off
- **THEN** it identifies ask as the default, shows any per-call policy override only through the registered action interface, explains that allow still needs an explicit continuation request, and explains deny/off refusal or disabling of remembered continuation
- **AND** none of these policies weakens ordinary build safety or adds policy arguments to directly parsed continuation strings

#### Scenario: Stop current work and pending recovery
- **WHEN** a player follows the [!stop](../../../../../src/agent/commands/actions.js:347) example
- **THEN** the guide explains that it interrupts current commands/actions and invalidates pending recovery, and does not promise that an immediate continuation will resume that canceled recovery

### Requirement: Natural dialogue cookbook is realistic and visibly model-mediated

The player guide SHALL include a realistic multi-turn player-to-agent workflow covering available packs, inventory/chest material sufficiency, safe mode selection on uneven ground, and building. It MUST label natural dialogue as illustrative model-mediated interaction, not a guaranteed parser contract or proof of unobserved game state.

#### Scenario: Work from discovery through a safe build
- **WHEN** a player reads the multi-turn dialogue
- **THEN** the conversation requests catalog discovery, asks the agent to verify inventory and accessible chest materials, discusses a safe placement mode on uneven ground, and proceeds to a concrete supported build request or action
- **AND** replies are illustrative and conditional on actual observations, missing materials are not silently assumed available, and the build preserves consent boundaries

### Requirement: Cookbook expansion retains executable documentation contracts

The guide and its documentation tests SHALL evolve together so accepted direct examples and scenario coverage remain checked while existing settings, safety, recovery, and public-documentation exclusions stay enforced. Player-facing prose MUST stay crisp and omit internal milestone numbers, debug logs, and OpenSpec terminology.

#### Scenario: Add directly parsed examples without weakening validation
- **WHEN** examples are added to the parser-checked chat section
- **THEN** documentation tests validate every extracted direct example and its expected request semantics, update the former fixed seven-example expectation, and keep illustrative LLM dialogue outside that extraction set
- **AND** coverage assertions fail if a required scenario family or cardinal direction is removed, rather than passing merely because a keyword exists elsewhere

#### Scenario: Verify the completed documentation change
- **WHEN** the documentation and coupled doc-contract tests are complete
- **THEN** npm run test:schematic && npm run test:ownership passes with existing settings-reference, bounds, safety, recovery, and editorial contracts retained
- **AND** application source, settings, dependencies, and runtime behavior are unchanged by this feature
