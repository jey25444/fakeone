import React, { useEffect, useRef, useState } from 'react';
import { observer } from 'mobx-react-lite';
import Text from '@/components/shared_ui/text';
import { localize } from '@deriv-com/translations';
import {
    generateDerivApiInstance,
    V2GetActiveClientId,
    V2GetActiveToken,
} from '@/external/bot-skeleton/services/api/appId';
import { tradeOptionToBuy } from '@/external/bot-skeleton/services/tradeEngine/utils/helpers';
import { contract_stages } from '@/constants/contract-stage';
import { useStore } from '@/hooks/useStore';
import './smart-trader.scss';

// Minimal trade types we will support initially
const TRADE_TYPES = [
    { value: 'DIGITOVER', label: 'Digits Over' },
    { value: 'DIGITUNDER', label: 'Digits Under' },
    { value: 'DIGITEVEN', label: 'Even' },
    { value: 'DIGITODD', label: 'Odd' },
    { value: 'DIGITMATCH', label: 'Matches' },
    { value: 'DIGITDIFF', label: 'Differs' },
];

const SmartTrader = observer(() => {
    const store = useStore();
    const { run_panel, transactions } = store;

    const apiRef = useRef<any>(null);
    const tickStreamIdRef = useRef<string | null>(null);
    const messageHandlerRef = useRef<((evt: MessageEvent) => void) | null>(null);

    // Per-tick trading controls
    const lastPurchaseEpochRef = useRef<number | null>(null);
    const stepRef = useRef<number>(0);
    const lossStreakRef = useRef<number>(0);
    const baseStakeRef = useRef<number>(0.5);
    const stakeRef = useRef<number>(0.5);

    const buyInFlightRef = useRef<boolean>(false);

    const lastOutcomeWasLossRef = useRef(false);

    const [is_authorized, setIsAuthorized] = useState(false);
    const [account_currency, setAccountCurrency] = useState<string>('USD');
    const [symbols, setSymbols] = useState<Array<{ symbol: string; display_name: string }>>([]);

    // Form state
    const [symbol, setSymbol] = useState<string>('');
    const [tradeType, setTradeType] = useState<string>('DIGITOVER');
    const [stake, setStake] = useState<number>(0.5);
    const [baseStake] = useState<number>(0.5);
    useEffect(() => {
        baseStakeRef.current = baseStake;
        stakeRef.current = stake;
    }, [baseStake, stake]);
    // Predictions
    const [ouPredPreLoss, setOuPredPreLoss] = useState<number>(5);
    const [ouPredPostLoss, setOuPredPostLoss] = useState<number>(5);
    const [mdPrediction, setMdPrediction] = useState<number>(5); // for match/diff
    // Martingale/recovery
    const [martingaleMultiplier, setMartingaleMultiplier] = useState<number>(1.0);

    // Live digits state
    const [digits, setDigits] = useState<number[]>([]);
    const [lastDigit, setLastDigit] = useState<number | null>(null);
    const [, setTicksProcessed] = useState<number>(0);

    const [status, setStatus] = useState<string>('');
    // UI toggles and counters
    const [altEvenOdd, setAltEvenOdd] = useState<boolean>(false);
    const [altOnLoss, setAltOnLoss] = useState<boolean>(false);
    const [consecWins] = useState<number>(0);
    const [consecLosses] = useState<number>(0);

    const [is_running, setIsRunning] = useState(false);
    const stopFlagRef = useRef<boolean>(false);

    const getHintClass = (d: number) => {
        if (tradeType === 'DIGITEVEN') return d % 2 === 0 ? 'is-green' : 'is-red';
        if (tradeType === 'DIGITODD') return d % 2 !== 0 ? 'is-green' : 'is-red';
        if (tradeType === 'DIGITOVER' || tradeType === 'DIGITUNDER') {
            const activePred = lastOutcomeWasLossRef.current ? ouPredPostLoss : ouPredPreLoss;
            if (tradeType === 'DIGITOVER') {
                if (d > Number(activePred)) return 'is-green';
                if (d < Number(activePred)) return 'is-red';
                return 'is-neutral';
            }
            if (tradeType === 'DIGITUNDER') {
                if (d < Number(activePred)) return 'is-green';
                if (d > Number(activePred)) return 'is-red';
                return 'is-neutral';
            }
        }
        return '';
    };

    useEffect(() => {
        // Initialize API connection and fetch active symbols
        const api = generateDerivApiInstance();
        apiRef.current = api;
        const init = async () => {
            try {
                // Fetch active symbols and keep ONLY volatility indices (digits allowed)
                const { active_symbols, error: asErr } = await api.send({ active_symbols: 'brief' });
                if (asErr) throw asErr;
                const syn = (active_symbols || [])
                    .filter((s: any) => s?.market === 'synthetic_index')
                    .filter(
                        (s: any) =>
                            /volatility/i.test(String(s?.display_name || '')) ||
                            /^R_/.test(String(s?.symbol || '')) ||
                            /1HZ/i.test(String(s?.symbol || ''))
                    )
                    .filter((s: any) => !s?.is_trading_suspended)
                    .map((s: any) => ({ symbol: s.symbol, display_name: s.display_name }))
                    .sort((a: any, b: any) => a.display_name.localeCompare(b.display_name));
                setSymbols(syn);
                if (!symbol && syn[0]?.symbol) setSymbol(syn[0].symbol);
                if (syn[0]?.symbol) startTicks(syn[0].symbol);
            } catch (e: any) {
                // eslint-disable-next-line no-console
                console.error('SmartTrader init error', e);
                setStatus(e?.message || 'Failed to load symbols');
            }
        };
        init();

        return () => {
            // Clean up streams and socket
            try {
                if (tickStreamIdRef.current) {
                    apiRef.current?.forget({ forget: tickStreamIdRef.current });
                    tickStreamIdRef.current = null;
                }
                if (messageHandlerRef.current) {
                    apiRef.current?.connection?.removeEventListener('message', messageHandlerRef.current);
                    messageHandlerRef.current = null;
                }
                api?.disconnect?.();
            } catch {
                /* noop */
            }
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const authorizeIfNeeded = async () => {
        if (is_authorized) return;
        const token = V2GetActiveToken();
        if (!token) {
            setStatus('No token found. Please log in and select an account.');
            throw new Error('No token');
        }
        const { authorize, error } = await apiRef.current.authorize(token);
        if (error) {
            setStatus(`Authorization error: ${error.message || error.code}`);
            throw error;
        }
        setIsAuthorized(true);
        const loginid = authorize?.loginid || V2GetActiveClientId();
        setAccountCurrency(authorize?.currency || 'USD');
        try {
            // Sync Smart Trader auth state into shared ClientStore so Transactions store keys correctly by account
            store?.client?.setLoginId?.(loginid || '');
            store?.client?.setCurrency?.(authorize?.currency || 'USD');
            store?.client?.setIsLoggedIn?.(true);
        } catch {
            // Handle auth sync errors silently
        }
    };

    const stopTicks = () => {
        try {
            if (tickStreamIdRef.current) {
                apiRef.current?.forget({ forget: tickStreamIdRef.current });
                tickStreamIdRef.current = null;
            }
            if (messageHandlerRef.current) {
                apiRef.current?.connection?.removeEventListener('message', messageHandlerRef.current);
                messageHandlerRef.current = null;
            }
        } catch {
            // Handle tick stream cleanup errors silently
        }
    };

    const startTicks = async (sym: string) => {
        stopTicks();
        setDigits([]);
        setLastDigit(null);
        setTicksProcessed(0);
        lastPurchaseEpochRef.current = null;
        stepRef.current = 0;
        lossStreakRef.current = 0;
        try {
            const { subscription, error } = await apiRef.current.send({ ticks: sym, subscribe: 1 });
            if (error) throw error;
            if (subscription?.id) tickStreamIdRef.current = subscription.id;
            // Listen for streaming ticks on the raw websocket
            const onMsg = async (evt: MessageEvent) => {
                try {
                    const data = JSON.parse(evt.data as any);
                    if (data?.msg_type === 'tick' && data?.tick?.symbol === sym) {
                        const quote = data.tick.quote;
                        const epoch = data.tick.epoch;
                        const digit = Number(String(quote).slice(-1));
                        setLastDigit(digit);
                        setDigits(prev => [...prev.slice(-8), digit]);
                        setTicksProcessed(prev => prev + 1);

                        // One purchase per new tick
                        if (is_running && !buyInFlightRef.current && epoch !== lastPurchaseEpochRef.current) {
                            buyInFlightRef.current = true;
                            lastPurchaseEpochRef.current = epoch;
                            try {
                                // Martingale x2 on loss
                                const effectiveStake =
                                    stepRef.current > 0
                                        ? Number((baseStakeRef.current * Math.pow(2, stepRef.current)).toFixed(2))
                                        : baseStakeRef.current;
                                if (effectiveStake !== stakeRef.current) setStake(effectiveStake);
                                await authorizeIfNeeded();
                                // Trade type adjustments: alternate even/odd if requested
                                let chosenType = tradeType;
                                if (tradeType === 'DIGITODD' || tradeType === 'DIGITEVEN') {
                                    if (altEvenOdd && (!altOnLoss || (altOnLoss && lastOutcomeWasLossRef.current))) {
                                        chosenType = tradeType === 'DIGITEVEN' ? 'DIGITODD' : 'DIGITEVEN';
                                    }
                                }
                                const trade_option: any = {
                                    amount: Number(effectiveStake),
                                    basis: 'stake',
                                    contractTypes: [chosenType],
                                    currency: account_currency,
                                    duration: 1,
                                    duration_unit: 't',
                                    symbol,
                                };
                                if (chosenType === 'DIGITOVER' || chosenType === 'DIGITUNDER') {
                                    trade_option.prediction = Number(
                                        lastOutcomeWasLossRef.current ? ouPredPostLoss : ouPredPreLoss
                                    );
                                } else if (chosenType === 'DIGITMATCH' || chosenType === 'DIGITDIFF') {
                                    trade_option.prediction = Number(mdPrediction);
                                }
                                const buy_req = tradeOptionToBuy(chosenType, trade_option);
                                const { buy, error } = await apiRef.current.buy(buy_req);
                                if (error) throw error;
                                setStatus(`Purchased: ${buy?.longcode || 'Contract'} (ID: ${buy?.contract_id})`);

                                // Seed transaction row
                                try {
                                    const symbol_display =
                                        symbols.find(s => s.symbol === symbol)?.display_name || symbol;
                                    transactions.onBotContractEvent({
                                        contract_id: buy?.contract_id,
                                        transaction_ids: { buy: buy?.transaction_id },
                                        buy_price: buy?.buy_price,
                                        currency: account_currency,
                                        contract_type: chosenType as any,
                                        underlying: symbol,
                                        display_name: symbol_display,
                                        date_start: Math.floor(Date.now() / 1000),
                                        status: 'open',
                                    } as any);
                                } catch {
                                    // Handle transaction seeding errors silently
                                }

                                // subscribe to contract updates for this purchase
                                try {
                                    const res = await apiRef.current.send({
                                        proposal_open_contract: 1,
                                        contract_id: buy?.contract_id,
                                        subscribe: 1,
                                    });
                                    const { error: subErr, proposal_open_contract: pocInit, subscription } = res || {};
                                    if (subErr) throw subErr;
                                    let pocSubId: string | null = subscription?.id || null;
                                    const targetId = String(buy?.contract_id || '');
                                    if (pocInit && String(pocInit?.contract_id || '') === targetId) {
                                        transactions.onBotContractEvent(pocInit);
                                        run_panel.setHasOpenContract(true);
                                    }
                                    const onPoc = (evt2: MessageEvent) => {
                                        try {
                                            const data2 = JSON.parse(evt2.data as any);
                                            if (data2?.msg_type === 'proposal_open_contract') {
                                                const poc = data2.proposal_open_contract;
                                                if (!pocSubId && data2?.subscription?.id)
                                                    pocSubId = data2.subscription.id;
                                                if (String(poc?.contract_id || '') === targetId) {
                                                    transactions.onBotContractEvent(poc);
                                                    if (poc?.is_sold || poc?.status === 'sold') {
                                                        if (pocSubId) apiRef.current?.forget?.({ forget: pocSubId });
                                                        apiRef.current?.connection?.removeEventListener(
                                                            'message',
                                                            onPoc
                                                        );
                                                        const profit = Number(poc?.profit || 0);
                                                        if (profit > 0) {
                                                            lastOutcomeWasLossRef.current = false;
                                                            lossStreakRef.current = 0;
                                                            stepRef.current = 0;
                                                            setStake(baseStakeRef.current);
                                                        } else {
                                                            lastOutcomeWasLossRef.current = true;
                                                            lossStreakRef.current += 1;
                                                            stepRef.current = Math.min(stepRef.current + 1, 50);
                                                        }
                                                    }
                                                }
                                            }
                                        } catch {
                                            // Handle parsing errors silently
                                        }
                                    };
                                    apiRef.current?.connection?.addEventListener('message', onPoc);
                                } catch {
                                    // Handle subscription errors silently
                                }
                            } catch (err: any) {
                                // eslint-disable-next-line no-console
                                console.error('per-tick buy error', err);
                                setStatus(`Error: ${err?.message || 'Buy failed'}`);
                            } finally {
                                buyInFlightRef.current = false;
                            }
                        }
                    }
                    if (data?.forget?.id && data?.forget?.id === tickStreamIdRef.current) {
                        // stopped
                    }
                } catch {
                    // Handle parsing errors silently
                }
            };
            messageHandlerRef.current = onMsg as any;
            apiRef.current?.connection?.addEventListener('message', onMsg as any);
        } catch (e: any) {
            // eslint-disable-next-line no-console
            console.error('startTicks error', e);
        }
    };

    // Ensure we have a symbol selected and subscribed
    if (!symbol && symbols[0]?.symbol) {
        setSymbol(symbols[0].symbol);
        startTicks(symbols[0].symbol);
    }

    const onRun = async () => {
        setStatus('');
        stopFlagRef.current = false;
        setIsRunning(true);
        run_panel.toggleDrawer(true);
        run_panel.setActiveTabIndex(1);
        run_panel.run_id = `smart-${Date.now()}`;
        run_panel.setIsRunning(true);
        run_panel.setContractStage(contract_stages.STARTING);

        // Ensure authorization and active tick stream before trading
        try {
            await authorizeIfNeeded();
        } catch {
            // Handle authorization errors silently
        }
        if (!symbol && symbols[0]?.symbol) {
            setSymbol(symbols[0].symbol);
            startTicks(symbols[0].symbol);
        }
        // Trading will now be driven by startTicks() tick handler
    };

    return (
        <div className='smart-trader'>
            <div className='smart-trader__container'>
                <div className='smart-trader__topbar'>
                    <div className='smart-trader__title'>{localize('Trade Every Tick')}</div>
                    <div className='smart-trader__actions-inline'>
                        <button type='button' className='smart-trader__chip smart-trader__chip--green'>
                            {localize('Risk settings')}
                        </button>

                        <div className='smart-trader__balance'>{Number(store?.client?.balance || 0).toFixed(2)}</div>
                    </div>
                </div>

                <div className='smart-trader__content'>
                    <div className='smart-trader__card'>
                        <div className='smart-trader__row smart-trader__row--two'>
                            <div className='smart-trader__field'>
                                <label htmlFor='st-symbol'>{localize('Volatility')}</label>
                                <select
                                    id='st-symbol'
                                    value={symbol}
                                    onChange={e => {
                                        const v = e.target.value;
                                        setSymbol(v);
                                        startTicks(v);
                                    }}
                                >
                                    {symbols.map(s => (
                                        <option key={s.symbol} value={s.symbol}>
                                            {s.display_name}
                                        </option>
                                    ))}
                                </select>

                                <div className='smart-trader__row smart-trader__row--two smart-trader__toggles'>
                                    <div className='smart-trader__toggle'>
                                        <label>{localize('Alternate Even and Odd')}</label>
                                        <label className='switch'>
                                            <input
                                                type='checkbox'
                                                checked={altEvenOdd}
                                                onChange={e => setAltEvenOdd(e.target.checked)}
                                            />
                                            <span className='slider round'></span>
                                        </label>
                                    </div>
                                    <div className='smart-trader__toggle'>
                                        <label>{localize('Alternate on Loss')}</label>
                                        <label className='switch'>
                                            <input
                                                type='checkbox'
                                                checked={altOnLoss}
                                                onChange={e => setAltOnLoss(e.target.checked)}
                                            />
                                            <span className='slider round'></span>
                                        </label>
                                    </div>
                                </div>
                            </div>
                            <div className='smart-trader__field'>
                                <label htmlFor='st-tradeType'>{localize('Trade type')}</label>
                                <select
                                    id='st-tradeType'
                                    value={tradeType}
                                    onChange={e => setTradeType(e.target.value)}
                                >
                                    {TRADE_TYPES.map(t => (
                                        <option key={t.value} value={t.value}>
                                            {t.label}
                                        </option>
                                    ))}
                                </select>
                            </div>
                        </div>

                        <div className='smart-trader__row smart-trader__row--compact'>
                            <div className='smart-trader__field'>
                                <label htmlFor='st-ticks'>{localize('Ticks')}</label>
                                <input id='st-ticks' type='number' min={1} max={1} value={1} disabled />
                            </div>
                            <div className='smart-trader__field'>
                                <label htmlFor='st-stake'>{localize('Stake')}</label>
                                <input
                                    id='st-stake'
                                    type='number'
                                    step='0.01'
                                    min={0.35}
                                    value={stake}
                                    onChange={e => setStake(Number(e.target.value))}
                                />

                                {/* Strategy controls */}
                                {tradeType === 'DIGITMATCH' || tradeType === 'DIGITDIFF' ? (
                                    <div className='smart-trader__row smart-trader__row--two'>
                                        <div className='smart-trader__field'>
                                            <label htmlFor='st-md-pred'>
                                                {localize('Match/Diff prediction digit')}
                                            </label>
                                            <input
                                                id='st-md-pred'
                                                type='number'
                                                min={0}
                                                max={9}
                                                value={mdPrediction}
                                                onChange={e => {
                                                    const v = Math.max(0, Math.min(9, Number(e.target.value)));
                                                    setMdPrediction(v);
                                                }}
                                            />
                                        </div>
                                        <div className='smart-trader__field'>
                                            <label htmlFor='st-martingale'>{localize('Martingale multiplier')}</label>
                                            <input
                                                id='st-martingale'
                                                type='number'
                                                min={1}
                                                step='0.1'
                                                value={martingaleMultiplier}
                                                onChange={e =>
                                                    setMartingaleMultiplier(Math.max(1, Number(e.target.value)))
                                                }
                                            />
                                        </div>
                                    </div>
                                ) : (
                                    <div className='smart-trader__row smart-trader__row--compact'>
                                        <div className='smart-trader__field'>
                                            <label htmlFor='st-ou-pred-pre'>
                                                {localize('Over/Under prediction (pre-loss)')}
                                            </label>
                                            <input
                                                id='st-ou-pred-pre'
                                                type='number'
                                                min={0}
                                                max={9}
                                                value={ouPredPreLoss}
                                                onChange={e =>
                                                    setOuPredPreLoss(Math.max(0, Math.min(9, Number(e.target.value))))
                                                }
                                            />
                                        </div>
                                        <div className='smart-trader__field'>
                                            <label htmlFor='st-ou-pred-post'>
                                                {localize('Over/Under prediction (after loss)')}
                                            </label>
                                            <input
                                                id='st-ou-pred-post'
                                                type='number'
                                                min={0}
                                                max={9}
                                                value={ouPredPostLoss}
                                                onChange={e =>
                                                    setOuPredPostLoss(Math.max(0, Math.min(9, Number(e.target.value))))
                                                }
                                            />
                                        </div>
                                        <div className='smart-trader__field'>
                                            <label htmlFor='st-martingale'>{localize('Martingale multiplier')}</label>
                                            <input
                                                id='st-martingale'
                                                type='number'
                                                min={1}
                                                step='0.1'
                                                value={martingaleMultiplier}
                                                onChange={e =>
                                                    setMartingaleMultiplier(Math.max(1, Number(e.target.value)))
                                                }
                                            />
                                        </div>
                                    </div>
                                )}
                            </div>
                        </div>

                        <div className='smart-trader__digits'>
                            {digits.map((d, idx) => (
                                <div
                                    key={`${idx}-${d}`}
                                    className={`smart-trader__digit ${d === lastDigit ? 'is-current' : ''} ${getHintClass(d)}`}
                                >
                                    {d}
                                </div>
                            ))}
                        </div>
                        <div className='smart-trader__footer-bar'>
                            <div className='smart-trader__footer-item'>
                                {localize('Total Profit/Loss:')} {Number(store?.summary_card?.profit || 0).toFixed(2)}
                            </div>
                            <div className='smart-trader__footer-item'>
                                {localize('Last Digit:')} {lastDigit ?? '-'}
                            </div>
                            <div className='smart-trader__footer-item'>
                                {localize('Consecutive Wins:')} {consecWins} {localize('Consecutive Losses:')}{' '}
                                {consecLosses}
                            </div>
                        </div>

                        <div className='smart-trader__cta'>
                            <button
                                className='smart-trader__cta-once'
                                onClick={() => onRun()}
                                disabled={is_running || !symbol}
                            >
                                {localize('Trade once')}
                            </button>
                            <button className='smart-trader__cta-auto' onClick={onRun} disabled={is_running || !symbol}>
                                {localize('Start auto trading')}
                            </button>
                        </div>

                        {status && (
                            <div className='smart-trader__status'>
                                <Text size='xs' color={/error|fail/i.test(status) ? 'loss-danger' : 'prominent'}>
                                    {status}
                                </Text>
                            </div>
                        )}
                    </div>
                </div>
            </div>
        </div>
    );
});

export default SmartTrader;
