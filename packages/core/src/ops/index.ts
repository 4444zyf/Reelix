// Importing this module declares every operation of core; the list then never changes.
import { sealCoreOperations } from "../registry.ts";
import "./media.ts";
import "../reasons.ts";
import "../inbox.ts";
import "../channels.ts";
import "../subtitles/pipeline.ts";
import "../anime.ts";
import "../follows.ts";
import "../adopt.ts";
import "../library-register.ts";
import "../themes.ts";
import "../plugins.ts";
import "../proposals.ts";
import "../standing.ts";
import "../programme.ts";
import "../curator.ts";
import "../collections.ts";
import "../film-night.ts";
import "../strategy.ts";
import "./metadata.ts";
import "./translate.ts";
import "../voice.ts";
import "../magpie.ts";
import "../mcp.ts";

export const CORE_OPERATIONS = sealCoreOperations();
