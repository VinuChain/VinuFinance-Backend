import type { BigNumberish, ContractFactory } from "ethers"

export type PoolParams = {
    tokens: string[]
    collTokenDecimals: BigNumberish
    loanTenor: BigNumberish
    maxLoanPerColl: BigNumberish
    rs: BigNumberish[]
    liquidityBnds: BigNumberish[]
    minLoan: BigNumberish
    creatorFee: BigNumberish
    minLiquidity: BigNumberish
    poolController: string
    rewardCoefficient: BigNumberish
}

// Encodes the BasePool constructor arguments for Controller.createPool. The types come
// from the compiled constructor; the named fields keep adjacent integers from being swapped.
export function encodePoolCreationParams(basePool: ContractFactory, params: PoolParams): string {
    return basePool.interface.encodeDeploy([
        params.tokens,
        params.collTokenDecimals,
        params.loanTenor,
        params.maxLoanPerColl,
        params.rs,
        params.liquidityBnds,
        params.minLoan,
        params.creatorFee,
        params.minLiquidity,
        params.poolController,
        params.rewardCoefficient,
    ])
}
