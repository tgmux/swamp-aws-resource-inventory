/**
 * Keeps plain-text secrets out of the inventory. Cloud Control returns some
 * resources with their settings in full: ECS task definitions and Lambda
 * functions with environment variables, instances with user data. Names are
 * kept, values are replaced, so it still shows which settings exist.
 *
 * This covers the places AWS puts such values, not every free-text field a
 * secret could be typed into (a container's command line, say).
 *
 * @module
 */

/** What a value is replaced with. */
export const REDACTED = "[redacted]";

/** A property name without case or separators: `--api-key` is `apikey`. */
const plain = (key: string) => key.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Properties that hold a secret, or a script likely to contain one. */
const SECRET_KEY = new RegExp(
  "(^secret|" + [
    "accesskey",
    "apikey",
    "authkey",
    "clientsecret",
    "connectionstring",
    // CloudFront's custom origin headers, often a shared secret.
    "headervalue",
    "passphrase",
    "password",
    "presharedkey",
    "privatekey",
    "secretkey",
    "secretstring",
    "token",
    "userdata",
    "userdataoverride",
  ].join("|") + ")$",
);

/** Tokens that only make a request unique or fetch a page. */
const HARMLESS_KEY =
  /^(next|client|clientrequest|creation|idempotency|synchronization)token$/;

/** Properties holding environment variables, as a list, a map or JSON text. */
const VARIABLES_KEY =
  /^(env|environment|environmentoverride|variables|.*environmentvariables)$/;

/** Types whose `Environment` is itself the map of variables. */
const ENVIRONMENT_IS_MAP = /^AWS::SageMaker::/;

/** Types whose top-level `Value` is the secret. */
const VALUE_IS_SECRET = new Set([
  "AWS::ApiGateway::ApiKey",
  "AWS::SSM::Parameter",
]);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A pointer to a secret kept elsewhere, not the secret. */
function isReference(value: string): boolean {
  return value === "" || value.startsWith("arn:") ||
    value.startsWith("{{resolve:");
}

/** Replace a value; an object in its place is structure, so look inside. */
function hide(value: unknown, type: string): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "object") return redactValues(value, type);
  return typeof value === "string" && isReference(value) ? value : REDACTED;
}

/** One `{ Name, Value }` entry of a variable list. */
function hideEntry(entry: unknown, type: string): unknown {
  if (!isObject(entry) || !("Value" in entry)) return redactValues(entry, type);
  // CodeBuild: these name a parameter or secret, they don't hold it.
  if (entry.Type === "PARAMETER_STORE" || entry.Type === "SECRETS_MANAGER") {
    return entry;
  }
  return { ...entry, Value: hide(entry.Value, type) };
}

function redactEntry(key: string, value: unknown, type: string): unknown {
  const name = plain(key);
  if (VARIABLES_KEY.test(name)) {
    if (Array.isArray(value)) return value.map((e) => hideEntry(e, type));
    // `Environment` alone is often a description ("production", or a build
    // machine), not the variables.
    const isVariables = name !== "environment" || ENVIRONMENT_IS_MAP.test(type);
    if (isVariables && isObject(value)) {
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, hide(v, type)]),
      );
    }
    // CodePipeline passes them as JSON text.
    if (isVariables && typeof value === "string") return hide(value, type);
  }
  if (
    typeof value === "string" && SECRET_KEY.test(name) &&
    !HARMLESS_KEY.test(name)
  ) {
    return hide(value, type);
  }
  return redactValues(value, type);
}

function redactValues(value: unknown, type: string): unknown {
  if (Array.isArray(value)) return value.map((v) => redactValues(v, type));
  if (!isObject(value)) return value;
  // Elastic Beanstalk sets environment variables as option settings.
  if (
    value.Namespace === "aws:elasticbeanstalk:application:environment" &&
    "Value" in value
  ) {
    return { ...value, Value: hide(value.Value, type) };
  }
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [k, redactEntry(k, v, type)]),
  );
}

/** A resource's properties with the values of likely secrets replaced. */
export function redactProperties(
  type: string,
  properties: Record<string, unknown>,
): Record<string, unknown> {
  const out = redactValues(properties, type) as Record<string, unknown>;
  return VALUE_IS_SECRET.has(type) && "Value" in out
    ? { ...out, Value: hide(out.Value, type) }
    : out;
}
