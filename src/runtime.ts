import * as NodeChildProcessSpawner from "@effect/platform-node/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodePath from "@effect/platform-node/NodePath";
import { Layer, References } from "effect";

/**
 * Everything the effectful code needs: child processes and an HTTP client (node:http
 * transport, so the limiter forwards response bytes unchanged; fetch would decompress them).
 * Logging is off: pi owns the terminal, and the user sees outcomes through pi's UI.
 */
export const AppLayer = Layer.mergeAll(
	Layer.provide(NodeChildProcessSpawner.layer, Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)),
	NodeHttpClient.layerNodeHttp,
	Layer.succeed(References.MinimumLogLevel, "None"),
);

export type AppServices = Layer.Success<typeof AppLayer>;
