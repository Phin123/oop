import { writeFileSync } from 'node:fs';
import { openapi } from '../test/helpers.ts';
writeFileSync(new URL('../../docs/openapi.json', import.meta.url), await openapi());
