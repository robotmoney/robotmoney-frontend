// The stub model service's port and the env name that overrides it (issue 1928).
// Its own file so the compose renderer reads them without loading the service.

/** The port the stub listens on, in its container. */
export const STUB_MODEL_PORT = 8099;
/** The env name that overrides it. */
export const STUB_MODEL_PORT_ENV = "RM_STUB_MODEL_PORT";
