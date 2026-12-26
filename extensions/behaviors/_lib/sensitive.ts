/**
 * Keeps plain-text secrets out of the inventory. Cloud Control returns some
 * resources with their settings in full: ECS task definitions and Lambda
 * functions with environment variables, instances with user data. Names are
 * kept, values are replaced, so it still shows which settings exist.
 *
 * This covers the places AWS puts such values, not every free-text field a
 * secret could be typed into.
 *
 * @module
 */

/** What a value is replaced with. */
export const REDACTED = "[redacted]";

/** Properties that hold a secret, or a script likely to contain one. */
const SECRET_KEY =
  /(^userdata|password|passphrase|secretstring|secret(access)?key|clientsecret|privatekey|apikey|authtoken|accesstoken)$/i;

/** Properties holding environment variables, as a list or a map. */
const VARIABLES_KEY =
  /^(environment|variables|(runtime)?environmentvariables)$/i;

/** Types whose `Environment` is itself the map of variables. */
const ENVIRONMENT_IS_MAP = /^AWS::SageMaker::/;

/** A pointer to a secret kept elsewhere, not the secret. */
function isReference(value: string): boolean {
  return value === "" || value.startsWith("arn:") ||
    value.startsWith("{{resolve:");
}

function hide(value: unknown): unknown {
  return typeof value === "string" && isReference(value) ? value : REDACTED;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One `{ Name, Value }` entry of a variable list. */
function hideEntry(entry: unknown, type: string): unknown {
  if (!isObject(entry) || !("Value" in entry)) return redactValues(entry, type);
  // CodeBuild: anything but PLAINTEXT names a parameter or secret.
  if (typeof entry.Type === "string" && entry.Type !== "PLAINTEXT") {
    return entry;
  }
  return { ...entry, Value: hide(entry.Value) };
}

function redactValues(value: unknown, type: string): unknown {
  if (Array.isArray(value)) return value.map((v) => redactValues(v, type));
  if (!isObject(value)) return value;
  // Elastic Beanstalk sets environment variables as option settings.
  if (
    value.Namespace === "aws:elasticbeanstalk:application:environment" &&
    "Value" in value
  ) {
    return { ...value, Value: hide(value.Value) };
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, v]) => {
      if (typeof v === "string" && SECRET_KEY.test(key)) return [key, hide(v)];
      if (VARIABLES_KEY.test(key)) {
        if (Array.isArray(v)) return [key, v.map((e) => hideEntry(e, type))];
        const isMap = key.toLowerCase() !== "environment" ||
          ENVIRONMENT_IS_MAP.test(type);
        if (isObject(v) && isMap) {
          return [
            key,
            Object.fromEntries(
              Object.entries(v).map(([name, x]) => [name, hide(x)]),
            ),
          ];
        }
      }
      return [key, redactValues(v, type)];
    }),
  );
}

/** A resource's properties with the values of likely secrets replaced. */
export function redactProperties(
  type: string,
  properties: Record<string, unknown>,
): Record<string, unknown> {
  const out = redactValues(properties, type) as Record<string, unknown>;
  return type === "AWS::SSM::Parameter" && "Value" in out
    ? { ...out, Value: hide(out.Value) }
    : out;
}
