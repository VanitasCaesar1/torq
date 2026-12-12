import { NitroModules } from 'react-native-nitro-modules'
import type { Torq } from './specs/Torq.nitro'

export const native = NitroModules.createHybridObject<Torq>('Torq')
