import { z } from 'zod';

// Vertex locations that keep processing inside EU member states: the `eu` multi-region
// endpoint and the regions in EU countries (not London's europe-west2 or Zurich's europe-west6).
export const EU_LOCATIONS: ReadonlySet<string> = new Set([
  'eu',
  'europe-central2',
  'europe-north1',
  'europe-north2',
  'europe-southwest1',
  'europe-west1',
  'europe-west3',
  'europe-west4',
  'europe-west8',
  'europe-west9',
  'europe-west10',
  'europe-west12',
]);

// Through Vertex AI (GCP credentials): each model is served from wherever Vertex offers it,
// independent of the app's region.
const vertexModelSchema = z
  .object({
    provider: z.enum(['vertex-anthropic', 'vertex-google']),
    id: z.string().min(1),
    location: z.string().min(1),
    baseUrl: z.url().optional(),
    allowNonEu: z.boolean(),
  })
  .refine((m) => m.allowNonEu || EU_LOCATIONS.has(m.location), {
    error: 'must be an EU location (set MODEL_ALLOW_NON_EU=true to override)',
    path: ['location'],
  });

// Straight to the Anthropic, Gemini or OpenAI API with an API key, for local testing without GCP.
// No data residency, so never in production.
const API_KEY_HINT = 'set ANTHROPIC_API_KEY, GOOGLE_GENERATIVE_AI_API_KEY or OPENAI_API_KEY';
const API_KEY_ENV = {
  anthropic: 'ANTHROPIC_API_KEY',
  google: 'GOOGLE_GENERATIVE_AI_API_KEY',
  openai: 'OPENAI_API_KEY',
} as const;

const apiModelSchema = z.object({
  provider: z.enum(['anthropic', 'google', 'openai']),
  id: z.string().min(1),
  apiKey: z.string({ error: API_KEY_HINT }).min(1, API_KEY_HINT),
  baseUrl: z.url().optional(),
});

const modelSchema = z.discriminatedUnion('provider', [vertexModelSchema, apiModelSchema]);

const configSchema = z
  .object({
    env: z.enum(['development', 'test', 'production']),
    logLevel: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']),
    databaseUrl: z.string().min(1),
    gcpProject: z.string().min(1).optional(),
    // The Cloud KMS key that wraps the WhatsApp auth state's data key (plent-infra output
    // `auth_state_kek`). Only the WhatsApp side needs it.
    kmsKey: z
      .string()
      .regex(/^projects\/[^/]+\/locations\/[^/]+\/keyRings\/[^/]+\/cryptoKeys\/[^/]+$/, {
        error: 'must be a crypto key resource name: projects/…/locations/…/keyRings/…/cryptoKeys/…',
      })
      .optional(),
    // Unset until the agent needs it, so the database and domain work run without a model.
    model: modelSchema.optional(),
  })
  .superRefine((c, ctx) => {
    if (c.model === undefined) return;
    if (c.model.provider.startsWith('vertex-') && c.gcpProject === undefined) {
      ctx.addIssue({ code: 'custom', message: 'required for Vertex models', path: ['gcpProject'] });
    }
    if (!c.model.provider.startsWith('vertex-') && c.env === 'production') {
      ctx.addIssue({
        code: 'custom',
        message: 'API-key providers are for local testing; production uses Vertex',
        path: ['model', 'provider'],
      });
    }
  });

export type Config = z.infer<typeof configSchema>;
export type ModelConfig = z.infer<typeof modelSchema>;

const envBool = z.stringbool().default(false);

function isApiProvider(provider: string | undefined): provider is keyof typeof API_KEY_ENV {
  return provider !== undefined && Object.hasOwn(API_KEY_ENV, provider);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Every field is passed; the provider's schema keeps the ones it uses.
  const model =
    env.MODEL_ID === undefined
      ? undefined
      : {
          provider: env.MODEL_PROVIDER,
          id: env.MODEL_ID,
          location: env.MODEL_LOCATION,
          baseUrl: env.MODEL_BASE_URL,
          allowNonEu: envBool.parse(env.MODEL_ALLOW_NON_EU),
          apiKey: isApiProvider(env.MODEL_PROVIDER)
            ? env[API_KEY_ENV[env.MODEL_PROVIDER]]
            : undefined,
        };

  const result = configSchema.safeParse({
    env: env.NODE_ENV ?? 'development',
    logLevel: env.LOG_LEVEL ?? 'info',
    databaseUrl: env.DATABASE_URL,
    gcpProject: env.GCP_PROJECT,
    kmsKey: env.KMS_KEY === '' ? undefined : env.KMS_KEY,
    model,
  });
  if (!result.success) {
    throw new Error(`Invalid configuration:\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}
