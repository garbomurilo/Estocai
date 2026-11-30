const path = require('path');
const backendNodeModules = path.join(__dirname, '..', '..', 'node_modules');
if (!module.paths.includes(backendNodeModules)) {
    module.paths.unshift(backendNodeModules);
}

const express = require('express');
const router = express.Router();
const { admin, db } = require('../config/firebase');
const { authMiddleware, verificarRole } = require('../middlewares/authMiddleware');

router.use(authMiddleware);

// RBAC: Reservas seguem as mesmas permissões de Vendas/PDV — acessível para ADMIN ('adm') e CAIXA ('caixa')
router.use(verificarRole(['adm', 'caixa']));

function getTenantRef(tenantId) {
    return db.collection('tenants').doc(String(tenantId));
}

const MSG_EXPEDIENTE_FECHADO = 'Expediente fechado. Abra o expediente para registrar vendas ou reservas.';

/**
 * Converte Firestore Timestamp, objeto serializado ({ _seconds, _nanoseconds } ou { seconds, nanoseconds }),
 * Date, número (ms) ou string de data para string ISO 8601 válida (ou null se ausente/inválida).
 */
function timestampParaISO(valor) {
    if (valor === null || valor === undefined || valor === '') return null;

    if (valor instanceof Date || Object.prototype.toString.call(valor) === '[object Date]') {
        return Number.isNaN(valor.getTime()) ? null : valor.toISOString();
    }

    if (typeof valor === 'number') {
        if (!Number.isFinite(valor)) return null;
        const d = new Date(valor);
        return Number.isNaN(d.getTime()) ? null : d.toISOString();
    }

    if (typeof valor === 'string') {
        const trimmed = valor.trim();
        if (!trimmed) return null;
        const d = /^\d+$/.test(trimmed) ? new Date(Number(trimmed)) : new Date(trimmed);
        return Number.isNaN(d.getTime()) ? null : d.toISOString();
    }

    if (typeof valor === 'object') {
        if (typeof valor.toDate === 'function') {
            try {
                const d = valor.toDate();
                const isDateObj = d instanceof Date || Object.prototype.toString.call(d) === '[object Date]';
                return (isDateObj && !Number.isNaN(d.getTime())) ? d.toISOString() : null;
            } catch (_) {
                return null;
            }
        }
        if (typeof valor.toMillis === 'function') {
            try {
                const d = new Date(valor.toMillis());
                return Number.isNaN(d.getTime()) ? null : d.toISOString();
            } catch (_) {
                return null;
            }
        }
        const secs = typeof valor._seconds === 'number'
            ? valor._seconds
            : (typeof valor.seconds === 'number' ? valor.seconds : null);
        if (secs !== null) {
            const nanos = typeof valor._nanoseconds === 'number'
                ? valor._nanoseconds
                : (typeof valor.nanoseconds === 'number' ? valor.nanoseconds : 0);
            const d = new Date(secs * 1000 + Math.floor(nanos / 1e6));
            return Number.isNaN(d.getTime()) ? null : d.toISOString();
        }
    }

    return null;
}

function timestampParaMillis(valor) {
    const iso = timestampParaISO(valor);
    if (!iso) return 0;
    const ms = new Date(iso).getTime();
    return Number.isNaN(ms) ? 0 : ms;
}

/**
 * Normaliza todos os campos de data de uma reserva para string ISO 8601 (ou null),
 * evitando que instâncias de Firestore Timestamp cheguem ao front-end como objetos.
 */
function normalizarDatasReserva(reservaRaw) {
    if (!reservaRaw || typeof reservaRaw !== 'object') return reservaRaw;
    const normalizada = { ...reservaRaw };

    const criadoEmISO = timestampParaISO(normalizada.criadoEm) || timestampParaISO(normalizada.createdAt) || null;
    const finalizadoEmISO = timestampParaISO(normalizada.finalizadoEm) || timestampParaISO(normalizada.finalizadaEm) || null;
    const canceladoEmISO = timestampParaISO(normalizada.canceladoEm) || timestampParaISO(normalizada.canceladaEm) || null;

    normalizada.criadoEm = criadoEmISO;
    if ('createdAt' in normalizada) normalizada.createdAt = criadoEmISO;
    normalizada.finalizadoEm = finalizadoEmISO;
    if ('finalizadaEm' in normalizada) normalizada.finalizadaEm = finalizadoEmISO;
    normalizada.canceladoEm = canceladoEmISO;
    if ('canceladaEm' in normalizada) normalizada.canceladaEm = canceladoEmISO;
    if ('atualizadoEm' in normalizada) normalizada.atualizadoEm = timestampParaISO(normalizada.atualizadoEm);
    if ('updatedAt' in normalizada) normalizada.updatedAt = timestampParaISO(normalizada.updatedAt);

    return normalizada;
}

/**
 * Valida se o estabelecimento (tenantId) possui um expediente aberto ('aberto' ou 'ABERTO').
 */
async function possuiExpedienteAberto(tenantId) {
    const expSnap = await getTenantRef(tenantId)
        .collection('expedientes')
        .where('status', 'in', ['aberto', 'ABERTO'])
        .limit(1)
        .get();
    return !expSnap.empty;
}

function consolidarItensPorProduto(itensRaw) {
    const mapa = new Map();
    for (const item of itensRaw) {
        if (!item || typeof item !== 'object') continue;
        const idProduto = String(item.id_produto || item.id || '').trim();
        const quantidade = Number(parseFloat(item.quantidade || 0));
        if (!idProduto || Number.isNaN(quantidade) || quantidade <= 0) {
            throw new Error('Item da reserva inválido: informe produto e quantidade maior que zero.');
        }

        if (mapa.has(idProduto)) {
            const anterior = mapa.get(idProduto);
            anterior.quantidade = Number((anterior.quantidade + quantidade).toFixed(4));
        } else {
            mapa.set(idProduto, {
                id_produto: idProduto,
                nome_produto: String(item.nome_produto || item.nome || '').trim(),
                quantidade: Number(quantidade.toFixed(4)),
                preco_unitario: item.preco_unitario !== undefined ? parseFloat(item.preco_unitario) : undefined
            });
        }
    }
    return Array.from(mapa.values());
}

/**
 * GET /api/reservas
 * Lista as reservas do tenant (/tenants/{tenantId}/reservas) com filtro opcional ?status=
 */
router.get('/', async (req, res) => {
    try {
        const statusFiltro = String(req.query.status || '').trim().toUpperCase();
        const snapshot = await getTenantRef(req.tenantId).collection('reservas').get();
        const reservas = [];
        snapshot.forEach(doc => {
            const data = doc.data();
            if (!data) return;
            const statusAtual = String(data.status || 'PENDENTE').toUpperCase();
            if (statusFiltro && statusFiltro !== 'TODAS' && statusAtual !== statusFiltro) {
                return;
            }
            reservas.push(normalizarDatasReserva({ id: doc.id, ...data, status: statusAtual }));
        });

        reservas.sort((a, b) => timestampParaMillis(b.criadoEm) - timestampParaMillis(a.criadoEm));
        return res.json(reservas);
    } catch (error) {
        console.error('[GET /api/reservas] Erro:', error);
        return res.status(500).json({ error: 'Erro ao listar reservas.' });
    }
});

/**
 * POST /api/reservas
 * Cria uma nova reserva de pedido em transação ACID (db.runTransaction):
 * - Exige expediente de caixa aberto no tenant.
 * - NÃO debita estoque físico (`estoque`).
 * - Incrementa `estoqueReservado` (standby) validando `disponivel = estoque - estoqueReservado >= quantidade`.
 * - NÃO registra venda, NÃO soma no caixa/expediente e NÃO pontua fidelidade.
 */
router.post('/', async (req, res) => {
    const tenantId = req.tenantId;
    const itensReq = Array.isArray(req.body.itens) ? req.body.itens : [];

    if (itensReq.length === 0) {
        return res.status(400).json({ error: 'A reserva deve conter ao menos um item.' });
    }

    let itensConsolidados;
    try {
        itensConsolidados = consolidarItensPorProduto(itensReq);
    } catch (err) {
        return res.status(400).json({ error: err.message });
    }

    const id_cliente = req.body.id_cliente ? String(req.body.id_cliente).trim() : null;
    const identificacao = String(req.body.identificacao || '').trim();
    const observacoes = String(req.body.observacoes || '').trim();
    const forma_pagamento_prevista = String(req.body.forma_pagamento || req.body.pagamento?.forma_pagamento || 'PIX').toUpperCase();

    try {
        // Validação obrigatória de expediente aberto antes de alterar standby ou gravar reserva
        const expedienteAberto = await possuiExpedienteAberto(tenantId);
        if (!expedienteAberto) {
            return res.status(400).json({ error: MSG_EXPEDIENTE_FECHADO });
        }

        const agoraISO = new Date().toISOString();
        const resultado = await db.runTransaction(async (transaction) => {
            const tenantRef = getTenantRef(tenantId);
            const produtosRef = tenantRef.collection('produtos');
            const clientesRef = tenantRef.collection('clientes');
            const reservasRef = tenantRef.collection('reservas');

            // 1. Fase de Leitura (todas as leituras antes das escritas)
            const leiturasProdutos = [];
            for (const item of itensConsolidados) {
                const prodRef = produtosRef.doc(item.id_produto);
                const prodSnap = await transaction.get(prodRef);
                leiturasProdutos.push({ item, prodRef, prodSnap });
            }

            let nomeCliente = String(req.body.nome_cliente || '').trim();
            if (id_cliente) {
                const clienteSnap = await transaction.get(clientesRef.doc(id_cliente));
                if (clienteSnap.exists) {
                    nomeCliente = clienteSnap.data().nome || nomeCliente;
                }
            }
            if (!nomeCliente) {
                nomeCliente = identificacao || 'Consumidor Final';
            }

            // 2. Validação de saldo disponível (estoque - estoqueReservado)
            const itensFormatados = [];
            const atualizacoesStandby = [];
            let valorTotal = 0.0;

            for (const { item, prodRef, prodSnap } of leiturasProdutos) {
                if (!prodSnap.exists) {
                    throw new Error(`Produto "${item.nome_produto || item.id_produto}" não encontrado.`);
                }

                const prodData = prodSnap.data();
                if (prodData.tipo_estoque !== 'DIA') {
                    throw new Error(`Apenas itens do Estoque do Dia podem ser reservados ("${prodData.nome}").`);
                }

                const estoqueFisico = Number(parseFloat(prodData.estoque || 0));
                const reservadoAtual = Number(parseFloat(prodData.estoqueReservado || 0));
                const disponivel = Number((estoqueFisico - reservadoAtual).toFixed(4));

                if (disponivel < item.quantidade) {
                    throw new Error(
                        `Saldo disponível insuficiente para reservar "${prodData.nome}". ` +
                        `Disponível: ${Math.max(0, disponivel)} (Físico: ${estoqueFisico}, Em standby: ${reservadoAtual}), Solicitado: ${item.quantidade}.`
                    );
                }

                const precoUnitario = (item.preco_unitario !== undefined && !Number.isNaN(item.preco_unitario))
                    ? Number(parseFloat(item.preco_unitario))
                    : Number(parseFloat(prodData.preco || 0));
                const subtotal = Number((item.quantidade * precoUnitario).toFixed(2));
                valorTotal += subtotal;

                const novoReservado = Number((reservadoAtual + item.quantidade).toFixed(4));
                atualizacoesStandby.push({ prodRef, novoReservado });

                itensFormatados.push({
                    id_produto: String(prodSnap.id),
                    nome_produto: String(item.nome_produto || prodData.nome),
                    quantidade: Number(item.quantidade),
                    preco_unitario: Number(precoUnitario),
                    subtotal
                });
            }

            // 3. Fase de Escrita Atômica (marca standby nos produtos + cria reserva)
            for (const { prodRef, novoReservado } of atualizacoesStandby) {
                transaction.update(prodRef, {
                    estoqueReservado: novoReservado
                });
            }

            const novaReservaRef = reservasRef.doc();
            const reservaDoc = {
                status: 'PENDENTE',
                id_cliente: id_cliente || null,
                nome_cliente: nomeCliente,
                identificacao: identificacao || nomeCliente,
                observacoes,
                forma_pagamento_prevista,
                valor_total: Number(valorTotal.toFixed(2)),
                itens: itensFormatados,
                criadoEm: admin.firestore.FieldValue.serverTimestamp(),
                criadoPor: req.uid,
                criadoPorNome: req.usuario?.nome || req.userEmail || 'Operador',
                finalizadoEm: null,
                finalizadoPor: null,
                pedidoId: null,
                canceladoEm: null,
                canceladoPor: null
            };

            transaction.set(novaReservaRef, reservaDoc);

            return normalizarDatasReserva({
                id: novaReservaRef.id,
                ...reservaDoc,
                criadoEm: agoraISO
            });
        });

        // Tenta ler o documento salvo para obter o timestamp exato gerado pelo Firestore
        let reservaResposta = resultado;
        try {
            const salvoSnap = await getTenantRef(tenantId).collection('reservas').doc(resultado.id).get();
            if (salvoSnap.exists) {
                reservaResposta = normalizarDatasReserva({ id: salvoSnap.id, ...salvoSnap.data() });
                if (!reservaResposta.criadoEm) reservaResposta.criadoEm = agoraISO;
            }
        } catch (_) {}

        return res.status(201).json({
            message: 'Reserva registrada com sucesso! Itens movidos para estoque em standby.',
            ...reservaResposta
        });
    } catch (error) {
        console.error('[POST /api/reservas] Erro:', error.message);
        return res.status(400).json({ error: error.message || 'Erro ao criar reserva.' });
    }
});

/**
 * POST /api/reservas/:id/finalizar
 * Converte uma reserva PENDENTE em venda efetiva em transação ACID:
 * - Valida expediente de caixa aberto ('aberto' ou 'ABERTO').
 * - Garante idempotência: bloqueia finalização dupla ou de reserva cancelada (HTTP 409).
 * - Debita definitivamente `estoque` físico e libera `estoqueReservado`.
 * - Registra movimentação de estoque e pedido concluído (somando automaticamente no expediente aberto).
 * - Aplica pontuação de fidelidade caso haja cliente vinculado (sem duplicar).
 */
router.post('/:id/finalizar', async (req, res) => {
    const tenantId = req.tenantId;
    const reservaId = String(req.params.id || '').trim();
    const formaPagamento = String(req.body.forma_pagamento || req.body.pagamento?.forma_pagamento || '').trim().toUpperCase();

    try {
        // Verifica expediente aberto antes de iniciar a transação de fechamento
        const expedienteAberto = await possuiExpedienteAberto(tenantId);
        if (!expedienteAberto) {
            return res.status(400).json({ error: MSG_EXPEDIENTE_FECHADO });
        }

        const agoraISO = new Date().toISOString();
        const resultado = await db.runTransaction(async (transaction) => {
            const tenantRef = getTenantRef(tenantId);
            const reservaRef = tenantRef.collection('reservas').doc(reservaId);
            const produtosRef = tenantRef.collection('produtos');
            const clientesRef = tenantRef.collection('clientes');
            const pedidosRef = tenantRef.collection('pedidos');
            const movimentacoesRef = tenantRef.collection('movimentacoes_estoque');

            // 1. Fase de Leitura
            const reservaSnap = await transaction.get(reservaRef);
            if (!reservaSnap.exists) {
                const err = new Error('Reserva não encontrada.');
                err.statusCode = 404;
                throw err;
            }

            const reservaData = reservaSnap.data();
            const statusAtual = String(reservaData.status || 'PENDENTE').toUpperCase();
            if (statusAtual !== 'PENDENTE') {
                const err = new Error(`Esta reserva já foi ${statusAtual === 'FINALIZADA' ? 'finalizada' : 'cancelada'} e não pode ser processada novamente.`);
                err.statusCode = 409;
                throw err;
            }

            const itensReserva = consolidarItensPorProduto(Array.isArray(reservaData.itens) ? reservaData.itens : []);
            if (itensReserva.length === 0) {
                throw new Error('A reserva não possui itens válidos para finalizar.');
            }

            const leiturasProdutos = [];
            for (const item of itensReserva) {
                const prodRef = produtosRef.doc(item.id_produto);
                const prodSnap = await transaction.get(prodRef);
                leiturasProdutos.push({ item, prodRef, prodSnap });
            }

            const tenantSnap = await transaction.get(tenantRef);

            const id_cliente = reservaData.id_cliente ? String(reservaData.id_cliente).trim() : null;
            let clienteRef = null;
            let clienteSnap = null;
            if (id_cliente) {
                clienteRef = clientesRef.doc(id_cliente);
                clienteSnap = await transaction.get(clienteRef);
            }

            // 2. Validação e preparação da baixa definitiva + liberação de standby
            const itensPedido = [];
            const baixasProdutos = [];
            let somaSubtotais = 0.0;

            for (const { item, prodRef, prodSnap } of leiturasProdutos) {
                if (!prodSnap.exists) {
                    throw new Error(`Produto "${item.nome_produto || item.id_produto}" não encontrado no estoque.`);
                }

                const prodData = prodSnap.data();
                const estoqueFisico = Number(parseFloat(prodData.estoque || 0));
                const reservadoAtual = Number(parseFloat(prodData.estoqueReservado || 0));

                if (estoqueFisico < item.quantidade) {
                    throw new Error(
                        `Estoque físico insuficiente para finalizar "${prodData.nome}". ` +
                        `Físico: ${estoqueFisico}, Reservado no pedido: ${item.quantidade}.`
                    );
                }

                const novoEstoque = Number(Math.max(0, estoqueFisico - item.quantidade).toFixed(4));
                const novoReservado = Number(Math.max(0, reservadoAtual - item.quantidade).toFixed(4));

                const precoUnitario = (item.preco_unitario !== undefined && !Number.isNaN(item.preco_unitario))
                    ? Number(parseFloat(item.preco_unitario))
                    : Number(parseFloat(prodData.preco || 0));
                const subtotal = Number((item.quantidade * precoUnitario).toFixed(2));
                somaSubtotais += subtotal;

                baixasProdutos.push({
                    prodRef,
                    id_produto: prodSnap.id,
                    nome_produto: prodData.nome,
                    quantidade: item.quantidade,
                    estoqueAnterior: estoqueFisico,
                    estoqueNovo: novoEstoque,
                    reservadoAnterior: reservadoAtual,
                    reservadoNovo: novoReservado
                });

                itensPedido.push({
                    id_produto: String(prodSnap.id),
                    nome_produto: String(item.nome_produto || prodData.nome),
                    quantidade: Number(item.quantidade),
                    preco_unitario: Number(precoUnitario),
                    subtotal
                });
            }

            const valorTotalFinal = Number(somaSubtotais.toFixed(2));
            const formaPagamentoFinal = ['PIX', 'DINHEIRO', 'CARTAO'].includes(formaPagamento)
                ? formaPagamento
                : (['PIX', 'DINHEIRO', 'CARTAO'].includes(String(reservaData.forma_pagamento_prevista || '').toUpperCase())
                    ? String(reservaData.forma_pagamento_prevista).toUpperCase()
                    : 'PIX');

            // 3. Fidelidade Variável (mesma regra de pedidosRoutes.js)
            const configFidelidade = tenantSnap.exists && tenantSnap.data().config_fidelidade
                ? tenantSnap.data().config_fidelidade
                : { meta_compras_premio: 10, valor_minimo_ponto: 0.0, descricao_premio: 'Prêmio Fidelidade', ativo: true };

            const regraAtiva = Boolean(configFidelidade.ativo);
            const valorMinimoPonto = parseFloat(configFidelidade.valor_minimo_ponto || 0.0);
            const metaComprasPremio = parseInt(configFidelidade.meta_compras_premio || 10, 10);
            const descricaoPremio = String(configFidelidade.descricao_premio || 'Prêmio Fidelidade');

            let infoFidelidade = {
                pontuou: false,
                quantidade_compras_validas: null,
                elegivel_premio: false,
                meta_compras_premio: metaComprasPremio,
                descricao_premio: descricaoPremio
            };

            if (regraAtiva && valorTotalFinal >= valorMinimoPonto && id_cliente && clienteSnap && clienteSnap.exists) {
                const clienteData = clienteSnap.data();
                const comprasAtuais = parseInt(clienteData.fidelidade?.quantidade_compras_validas || 0, 10);
                const novasCompras = parseInt(comprasAtuais + 1, 10);
                const elegivelPremio = Boolean(clienteData.fidelidade?.elegivel_premio) || (novasCompras >= metaComprasPremio);

                transaction.update(clienteRef, {
                    fidelidade: {
                        quantidade_compras_validas: novasCompras,
                        elegivel_premio: Boolean(elegivelPremio)
                    }
                });

                infoFidelidade = {
                    pontuou: true,
                    quantidade_compras_validas: novasCompras,
                    elegivel_premio: elegivelPremio,
                    meta_compras_premio: metaComprasPremio,
                    descricao_premio: descricaoPremio
                };
            }

            // 4. Fase de Escrita Atômica
            for (const b of baixasProdutos) {
                transaction.update(b.prodRef, {
                    estoque: b.estoqueNovo,
                    estoqueReservado: b.reservadoNovo
                });
            }

            const novoPedidoRef = pedidosRef.doc();
            const pedidoDoc = {
                id_cliente: id_cliente || null,
                id_reserva: reservaId,
                origem: 'RESERVA',
                data_hora: admin.firestore.FieldValue.serverTimestamp(),
                tipo_pedido: 'RESERVA',
                status: 'CONCLUIDO',
                valor_desconto: 0.0,
                valor_total: valorTotalFinal,
                pagamento: {
                    forma_pagamento: formaPagamentoFinal,
                    status: 'PAGO'
                },
                itens: itensPedido
            };
            transaction.set(novoPedidoRef, pedidoDoc);

            const movRef = movimentacoesRef.doc();
            transaction.set(movRef, {
                tipo: 'SAIDA_RESERVA_FINALIZADA',
                reservaId,
                pedidoId: novoPedidoRef.id,
                data_hora: admin.firestore.FieldValue.serverTimestamp(),
                operadoPor: req.uid,
                operadoPorNome: req.usuario?.nome || req.userEmail || 'Operador',
                itens: baixasProdutos.map(b => ({
                    id_produto: b.id_produto,
                    nome_produto: b.nome_produto,
                    quantidade: b.quantidade,
                    estoqueAnterior: b.estoqueAnterior,
                    estoqueNovo: b.estoqueNovo
                }))
            });

            transaction.update(reservaRef, {
                status: 'FINALIZADA',
                forma_pagamento_final: formaPagamentoFinal,
                finalizadoEm: admin.firestore.FieldValue.serverTimestamp(),
                finalizadoPor: req.uid,
                finalizadoPorNome: req.usuario?.nome || req.userEmail || 'Operador',
                pedidoId: novoPedidoRef.id
            });

            return {
                id: reservaId,
                reservaId,
                status: 'FINALIZADA',
                pedidoId: novoPedidoRef.id,
                forma_pagamento: formaPagamentoFinal,
                valor_total: valorTotalFinal,
                criadoEm: timestampParaISO(reservaData.criadoEm) || timestampParaISO(reservaData.createdAt) || null,
                finalizadoEm: agoraISO,
                canceladoEm: null,
                fidelidade_resultado: infoFidelidade
            };
        });

        let reservaNormalizada = {};
        try {
            const atualSnap = await getTenantRef(tenantId).collection('reservas').doc(reservaId).get();
            if (atualSnap.exists) {
                reservaNormalizada = normalizarDatasReserva({ id: atualSnap.id, ...atualSnap.data() });
            }
        } catch (_) {}

        return res.status(200).json({
            message: `Reserva finalizada com sucesso! Venda registrada em ${resultado.forma_pagamento}.`,
            ...reservaNormalizada,
            ...resultado,
            criadoEm: reservaNormalizada.criadoEm || resultado.criadoEm,
            finalizadoEm: reservaNormalizada.finalizadoEm || resultado.finalizadoEm
        });
    } catch (error) {
        const status = error.statusCode || 400;
        console.error('[POST /api/reservas/:id/finalizar] Erro:', error.message);
        return res.status(status).json({ error: error.message || 'Erro ao finalizar reserva.' });
    }
});

/**
 * POST /api/reservas/:id/cancelar
 * Cancela uma reserva PENDENTE em transação ACID:
 * - Garante idempotência: impede cancelar novamente ou cancelar reserva já finalizada (HTTP 409).
 * - Devolve integralmente as quantidades de `estoqueReservado` para o saldo disponível.
 * - Não altera estoque físico, caixa, pedidos nem fidelidade.
 */
router.post('/:id/cancelar', async (req, res) => {
    const tenantId = req.tenantId;
    const reservaId = String(req.params.id || '').trim();

    try {
        const agoraISO = new Date().toISOString();
        const resultado = await db.runTransaction(async (transaction) => {
            const tenantRef = getTenantRef(tenantId);
            const reservaRef = tenantRef.collection('reservas').doc(reservaId);
            const produtosRef = tenantRef.collection('produtos');

            // 1. Fase de Leitura
            const reservaSnap = await transaction.get(reservaRef);
            if (!reservaSnap.exists) {
                const err = new Error('Reserva não encontrada.');
                err.statusCode = 404;
                throw err;
            }

            const reservaData = reservaSnap.data();
            const statusAtual = String(reservaData.status || 'PENDENTE').toUpperCase();
            if (statusAtual !== 'PENDENTE') {
                const err = new Error(`Esta reserva já foi ${statusAtual === 'FINALIZADA' ? 'finalizada' : 'cancelada'} e não pode ser cancelada novamente.`);
                err.statusCode = 409;
                throw err;
            }

            const itensReserva = Array.isArray(reservaData.itens)
                ? consolidarItensPorProduto(reservaData.itens)
                : [];

            const leiturasProdutos = [];
            for (const item of itensReserva) {
                const prodRef = produtosRef.doc(item.id_produto);
                const prodSnap = await transaction.get(prodRef);
                leiturasProdutos.push({ item, prodRef, prodSnap });
            }

            // 2. Fase de Escrita Atômica (libera standby e marca reserva como CANCELADA)
            for (const { item, prodRef, prodSnap } of leiturasProdutos) {
                if (!prodSnap.exists) continue;
                const prodData = prodSnap.data();
                const reservadoAtual = Number(parseFloat(prodData.estoqueReservado || 0));
                const novoReservado = Number(Math.max(0, reservadoAtual - item.quantidade).toFixed(4));
                transaction.update(prodRef, {
                    estoqueReservado: novoReservado
                });
            }

            transaction.update(reservaRef, {
                status: 'CANCELADA',
                canceladoEm: admin.firestore.FieldValue.serverTimestamp(),
                canceladoPor: req.uid,
                canceladoPorNome: req.usuario?.nome || req.userEmail || 'Operador'
            });

            return {
                id: reservaId,
                status: 'CANCELADA',
                criadoEm: timestampParaISO(reservaData.criadoEm) || timestampParaISO(reservaData.createdAt) || null,
                finalizadoEm: null,
                canceladoEm: agoraISO
            };
        });

        let reservaNormalizada = {};
        try {
            const atualSnap = await getTenantRef(tenantId).collection('reservas').doc(reservaId).get();
            if (atualSnap.exists) {
                reservaNormalizada = normalizarDatasReserva({ id: atualSnap.id, ...atualSnap.data() });
            }
        } catch (_) {}

        return res.status(200).json({
            message: 'Reserva cancelada com sucesso! Itens devolvidos ao saldo disponível.',
            ...reservaNormalizada,
            ...resultado,
            criadoEm: reservaNormalizada.criadoEm || resultado.criadoEm,
            canceladoEm: reservaNormalizada.canceladoEm || resultado.canceladoEm
        });
    } catch (error) {
        const status = error.statusCode || 400;
        console.error('[POST /api/reservas/:id/cancelar] Erro:', error.message);
        return res.status(status).json({ error: error.message || 'Erro ao cancelar reserva.' });
    }
});

module.exports = router;
