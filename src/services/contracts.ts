import { getAddress, isAddress, parseEventLogs, parseUnits, type Address } from 'viem'
import { ARC_USDC_ADDRESS } from '../config/arc'
import { arcPublicClient, getWalletClient, type WalletProvider } from './wallet'

const FALLBACK_FACTORY = '0x7181198ee7c390D2eCC9B7d856A0ACB12Bcf2746'
const configuredFactory = import.meta.env.VITE_ARC_SPLIT_FACTORY_ADDRESS || FALLBACK_FACTORY
export const factoryAddress = configuredFactory && isAddress(configuredFactory) ? getAddress(configuredFactory) : undefined
export const isFactoryConfigured = Boolean(factoryAddress)

export const erc20Abi = [
  { type: 'function', name: 'allowance', stateMutability: 'view', inputs: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [{ name: 'spender', type: 'address' }, { name: 'amount', type: 'uint256' }], outputs: [{ type: 'bool' }] },
] as const

export const factoryAbi = [
  { type: 'function', name: 'createSplit', stateMutability: 'nonpayable', inputs: [{ name: 'recipients', type: 'address[]' }, { name: 'bps', type: 'uint16[]' }], outputs: [{ name: 'vault', type: 'address' }] },
  { type: 'function', name: 'getVaultsByOwner', stateMutability: 'view', inputs: [{ name: 'owner', type: 'address' }], outputs: [{ type: 'address[]' }] },
  { type: 'function', name: 'getVaultsByRecipient', stateMutability: 'view', inputs: [{ name: 'recipient', type: 'address' }], outputs: [{ type: 'address[]' }] },
  { type: 'function', name: 'allVaults', stateMutability: 'view', inputs: [{ type: 'uint256' }], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'allVaultsLength', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  { type: 'event', name: 'SplitCreated', inputs: [{ indexed: true, name: 'owner', type: 'address' }, { indexed: true, name: 'vault', type: 'address' }, { indexed: false, name: 'recipients', type: 'uint256' }], anonymous: false },
] as const

export const vaultAbi = [
  { type: 'function', name: 'deposit', stateMutability: 'nonpayable', inputs: [{ name: 'amount', type: 'uint256' }], outputs: [] },
  { type: 'function', name: 'claim', stateMutability: 'nonpayable', inputs: [], outputs: [] },
  { type: 'function', name: 'claimableOf', stateMutability: 'view', inputs: [{ name: 'account', type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'totalDeposited', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'getRecipients', stateMutability: 'view', inputs: [], outputs: [{ type: 'address[]' }, { type: 'uint16[]' }] },
  { type: 'event', name: 'Deposited', inputs: [{ indexed: true, name: 'depositor', type: 'address' }, { indexed: false, name: 'amount', type: 'uint256' }], anonymous: false },
  { type: 'event', name: 'Claimed', inputs: [{ indexed: true, name: 'recipient', type: 'address' }, { indexed: false, name: 'amount', type: 'uint256' }], anonymous: false },
] as const

export type VaultData = { address: Address; recipients: Address[]; bps: number[]; totalDeposited: bigint; claimable: bigint }

function requireFactory(): Address {
  if (!factoryAddress) throw new Error('ArcSplit factory is not configured. Deploy the contracts, then add VITE_ARC_SPLIT_FACTORY_ADDRESS to .env.')
  return factoryAddress
}

export async function listVaults(owner: Address) {
  const factory = requireFactory()
  const vaults = await arcPublicClient.readContract({ address: factory, abi: factoryAbi, functionName: 'getVaultsByOwner', args: [owner] })
  return [...vaults]
}

const KNOWN_VAULTS_PREFIX = 'arcsplit.knownVaults.v1.'
const RECENT_SCAN_LIMIT = 80
const SCAN_CHUNK_SIZE = 20

/**
 * Vaults discovered for this account in earlier sessions. Split recipients are
 * immutable onchain, so a vault verified once stays valid — caching it means a
 * recipient vault never disappears just because newer vaults pushed it out of
 * the recent-scan window below.
 */
function loadKnownVaults(account: Address): Address[] {
  try {
    const raw = localStorage.getItem(KNOWN_VAULTS_PREFIX + account.toLowerCase())
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((value): value is string => typeof value === 'string' && isAddress(value))
      .map((value) => getAddress(value))
  } catch {
    return []
  }
}

function saveKnownVaults(account: Address, vaults: Address[]) {
  try {
    localStorage.setItem(KNOWN_VAULTS_PREFIX + account.toLowerCase(), JSON.stringify(vaults))
  } catch {
    /* storage unavailable — discovery still works, it just rescans next time */
  }
}

/** Vaults this account created, is a recipient of, or opened via a share link. */
export async function listAccessibleVaults(account: Address, extra: Address[] = []) {
  const factory = requireFactory()
  const owned = await listVaults(account)

  // Preferred path: newer factories index vaults by recipient, so discovery is
  // one call and complete. The originally deployed factory predates the index.
  let indexed: Address[] | null = null
  try {
    indexed = [...await arcPublicClient.readContract({ address: factory, abi: factoryAbi, functionName: 'getVaultsByRecipient', args: [account] })]
  } catch {
    indexed = null
  }

  const known = new Set<string>()
  const ordered: Address[] = []
  const add = (vault: Address) => {
    const key = vault.toLowerCase()
    if (known.has(key)) return
    known.add(key)
    ordered.push(vault)
  }
  owned.forEach(add)
  if (indexed) indexed.forEach(add)
  loadKnownVaults(account).forEach(add)
  extra.forEach((vault) => add(getAddress(vault)))

  if (!indexed) {
    // Fallback for the deployed factory: scan the most recent vaults and check
    // membership, in chunks so the RPC is not hit with one huge parallel burst.
    const length = await arcPublicClient.readContract({ address: factory, abi: factoryAbi, functionName: 'allVaultsLength' })
    const total = Number(length)
    const start = Math.max(0, total - RECENT_SCAN_LIMIT)
    const indexes = Array.from({ length: total - start }, (_, offset) => start + offset)

    const recent: Address[] = []
    for (let i = 0; i < indexes.length; i += SCAN_CHUNK_SIZE) {
      const batch = await Promise.all(indexes.slice(i, i + SCAN_CHUNK_SIZE).map((index) =>
        arcPublicClient.readContract({ address: factory, abi: factoryAbi, functionName: 'allVaults', args: [BigInt(index)] })))
      recent.push(...batch)
    }

    const accountHex = account.toLowerCase()
    const candidates = recent.filter((vault) => !known.has(vault.toLowerCase()))
    for (let i = 0; i < candidates.length; i += SCAN_CHUNK_SIZE) {
      await Promise.all(candidates.slice(i, i + SCAN_CHUNK_SIZE).map(async (vault) => {
        try {
          const [recipients] = await arcPublicClient.readContract({ address: vault, abi: vaultAbi, functionName: 'getRecipients' })
          if (recipients.some((recipient) => recipient.toLowerCase() === accountHex)) add(vault)
        } catch {
          /* ignore malformed vault addresses */
        }
      }))
    }
  }

  saveKnownVaults(account, ordered)
  return ordered
}

export async function readVault(vault: Address, account: Address): Promise<VaultData> {
  const [recipientsResponse, totalDeposited, claimable] = await Promise.all([
    arcPublicClient.readContract({ address: vault, abi: vaultAbi, functionName: 'getRecipients' }),
    arcPublicClient.readContract({ address: vault, abi: vaultAbi, functionName: 'totalDeposited' }),
    arcPublicClient.readContract({ address: vault, abi: vaultAbi, functionName: 'claimableOf', args: [account] }),
  ])
  const [recipients, bps] = recipientsResponse
  return { address: vault, recipients: Array.from(recipients), bps: Array.from(bps, Number), totalDeposited, claimable }
}

export async function readAllowance(owner: Address, spender: Address) {
  return arcPublicClient.readContract({ address: ARC_USDC_ADDRESS, abi: erc20Abi, functionName: 'allowance', args: [owner, spender] })
}

export async function approveUsdc(provider: WalletProvider, account: Address, spender: Address, amount: bigint) {
  const client = getWalletClient(provider)
  const hash = await client.writeContract({ account, address: ARC_USDC_ADDRESS, abi: erc20Abi, functionName: 'approve', args: [spender, amount] })
  return arcPublicClient.waitForTransactionReceipt({ hash })
}

export async function createSplit(provider: WalletProvider, account: Address, recipients: Address[], bps: number[]) {
  const factory = requireFactory()
  const client = getWalletClient(provider)
  const hash = await client.writeContract({ account, address: factory, abi: factoryAbi, functionName: 'createSplit', args: [recipients, bps] })
  const receipt = await arcPublicClient.waitForTransactionReceipt({ hash })
  const logs = parseEventLogs({ abi: factoryAbi, logs: receipt.logs, eventName: 'SplitCreated' })
  const vault = logs[0]?.args.vault
  if (!vault) throw new Error('Split was created, but the factory event could not be decoded.')
  return { receipt, vault }
}

/** Parse a user-entered USDC amount (the ERC-20 USDC has 6 decimals) with a friendly error. */
export function parseUsdcAmount(amount: string): bigint {
  const trimmed = amount.trim()
  if (!/^\d+(\.\d{1,6})?$/.test(trimmed)) {
    throw new Error('Enter a valid USDC amount with up to 6 decimal places.')
  }
  const value = parseUnits(trimmed, 6)
  if (value <= 0n) throw new Error('Enter a USDC amount greater than zero.')
  return value
}

export async function depositToVault(provider: WalletProvider, account: Address, vault: Address, amount: string) {
  const client = getWalletClient(provider)
  const hash = await client.writeContract({ account, address: vault, abi: vaultAbi, functionName: 'deposit', args: [parseUsdcAmount(amount)] })
  return arcPublicClient.waitForTransactionReceipt({ hash })
}

export async function claimFromVault(provider: WalletProvider, account: Address, vault: Address) {
  const client = getWalletClient(provider)
  const hash = await client.writeContract({ account, address: vault, abi: vaultAbi, functionName: 'claim', args: [] })
  return arcPublicClient.waitForTransactionReceipt({ hash })
}
