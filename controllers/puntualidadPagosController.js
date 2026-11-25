const prisma = require('../config/prisma');
const { todayLima } = require('../utils/dateUtils');
const {
  normalizarTexto,
  normalizarMesesPlantilla,
  montoTotalVigente,
} = require('../services/pensiones/calculoConceptos');

const MESES = [
  ['ENERO', 1], ['ENE', 1], ['FEBRERO', 2], ['FEB', 2], ['MARZO', 3], ['MAR', 3],
  ['ABRIL', 4], ['ABR', 4], ['MAYO', 5], ['MAY', 5], ['JUNIO', 6], ['JUN', 6],
  ['JULIO', 7], ['JUL', 7], ['AGOSTO', 8], ['AGO', 8], ['SEPTIEMBRE', 9], ['SETIEMBRE', 9], ['SEP', 9],
  ['OCTUBRE', 10], ['OCT', 10], ['NOVIEMBRE', 11], ['NOV', 11], ['DICIEMBRE', 12], ['DIC', 12],
];

const mesDelConcepto = (concepto) => {
  const texto = normalizarTexto(`${concepto?.clave || ''} ${concepto?.nombre || ''}`);
  const encontrado = MESES.find(([nombre]) => new RegExp(`(^|[^A-Z])${nombre}($|[^A-Z])`).test(texto));
  return encontrado ? encontrado[1] : null;
};

const fechaVencimiento = (anio, mes, dia) => {
  if (!mes) return null;
  const ultimoDia = new Date(Date.UTC(anio, mes, 0)).getUTCDate();
  return new Date(Date.UTC(anio, mes - 1, Math.min(Math.max(Number(dia) || 25, 1), ultimoDia)));
};

const fechaPagoCompleto = (pagos, total) => {
  let acumulado = 0;
  for (const pago of pagos || []) {
    acumulado += Number(pago.monto || 0);
    if (acumulado + 0.0001 >= total) return pago.fecha_pago;
  }
  return null;
};

const diferenciaDias = (desde, hasta) => Math.round((hasta.getTime() - desde.getTime()) / 86400000);

const reportePuntualidad = async (req, res) => {
  const { id_nivel, id_grado, id_aula } = req.query;
  try {
    const anioActivo = await prisma.tbl_anios_escolares.findFirst({ where: { activo: true } });
    if (!anioActivo) return res.status(400).json({ error: 'No hay año escolar activo' });

    const plantilla = await prisma.tbl_plantilla_pension.findFirst({ where: { id_anio_escolar: anioActivo.id } });
    if (!plantilla) return res.status(404).json({ error: 'No hay plantilla de pensión configurada' });

    const config = await prisma.tbl_config_pension_reminder.findFirst();
    const diaVencimiento = Math.min(Math.max(Number(config?.dia_inicio || 25), 1), 28);
    const where = { estado: { in: ['ACTIVO', 'RETIRADO'] } };
    if (id_aula) where.id_aula = Number(id_aula);
    else if (id_grado) where.tbl_aulas = { id_grado: Number(id_grado) };
    else if (id_nivel) where.tbl_aulas = { tbl_grados: { id_nivel: Number(id_nivel) } };

    const [alumnos, hoy] = await Promise.all([
      prisma.tbl_alumnos.findMany({
        where,
        include: {
          tbl_aulas: { include: { tbl_grados: { include: { tbl_niveles: { select: { id: true, nombre: true } } } } } },
          tbl_padres_alumnos: { include: { tbl_padres: { select: { nombre_completo: true, celular: true } } } },
          tbl_estado_pension: {
            where: { id_plantilla: plantilla.id },
            include: { tbl_pagos_pension: { orderBy: [{ fecha_pago: 'asc' }, { id: 'asc' }] } },
          },
        },
        orderBy: { nombre_completo: 'asc' },
      }),
      Promise.resolve(todayLima().date),
    ]);

    const conceptos = normalizarMesesPlantilla(plantilla.meses_json);
    const resumen = { total_familias: alumnos.length, EXCELENTE: 0, REGULAR: 0, SEGUIMIENTO: 0, RIESGO_ALTO: 0, SIN_DATOS: 0 };
    const registros = alumnos.map((alumno) => {
      const aula = alumno.tbl_aulas;
      const grado = aula?.tbl_grados;
      const nivel = grado?.tbl_niveles;
      const estados = new Map((alumno.tbl_estado_pension || []).map((estado) => [estado.clave_mes, estado]));
      const detalle = [];
      let pagosATiempo = 0;
      let vencidos = 0;
      let saldoVencido = 0;
      const pagosCompletos = [];

      for (const concepto of conceptos) {
        const vencimiento = fechaVencimiento(anioActivo.anio, mesDelConcepto(concepto), diaVencimiento);
        if (!vencimiento || vencimiento > hoy) continue;
        const estado = estados.get(concepto.clave);
        if (estado?.estado === 'NO_CORRESPONDE') continue;
        const total = Number(montoTotalVigente(alumno, concepto, estado) || 0);
        if (total <= 0) continue;
        const pagado = Number(estado?.monto_pagado || 0);
        const fechaCompleto = fechaPagoCompleto(estado?.tbl_pagos_pension, total);
        const dias = fechaCompleto ? diferenciaDias(vencimiento, fechaCompleto) : null;
        const puntual = Boolean(fechaCompleto && dias <= 0);
        const saldo = Math.max(total - pagado, 0);
        if (puntual) pagosATiempo += 1;
        if (fechaCompleto) pagosCompletos.push(dias);
        if (saldo > 0) { vencidos += 1; saldoVencido += saldo; }
        detalle.push({
          clave: concepto.clave, concepto: concepto.nombre,
          vencimiento: vencimiento.toISOString().slice(0, 10), total, pagado, saldo,
          fecha_pago_completo: fechaCompleto ? fechaCompleto.toISOString().slice(0, 10) : null,
          puntual, dias_diferencia: dias,
        });
      }

      const conceptosEvaluados = detalle.length;
      const puntualidad = conceptosEvaluados ? Math.round((pagosATiempo / conceptosEvaluados) * 100) : null;
      // Solo se considera riesgo alto cuando existe una deuda acumulada relevante:
      // tres mensualidades vencidas o el equivalente a tres pensiones mensuales.
      const pensionBase = Math.max(Number(alumno.monto_pension || 0), 1);
      const altoRiesgo = vencidos >= 3 || saldoVencido >= pensionBase * 3;
      const grupo = altoRiesgo ? 'RIESGO_ALTO'
        : puntualidad === null ? 'SIN_DATOS'
          : puntualidad >= 90 ? 'EXCELENTE'
            : puntualidad >= 60 ? 'REGULAR' : 'SEGUIMIENTO';
      resumen[grupo] += 1;
      const apoderado = alumno.tbl_padres_alumnos?.tbl_padres;
      return {
        id_alumno: alumno.id, codigo_alumno: alumno.codigo_alumno, alumno: alumno.nombre_completo,
        apoderado: apoderado?.nombre_completo || 'Sin apoderado', celular: apoderado?.celular || null,
        nivel: nivel?.nombre || 'Sin nivel', id_nivel: nivel?.id || null,
        grado: grado?.nombre || 'Sin grado', id_grado: grado?.id || null,
        aula: grado ? `${grado.nombre} ${aula?.seccion || ''}`.trim() : 'Sin aula', id_aula: aula?.id || null,
        grupo, puntualidad, pagos_a_tiempo: pagosATiempo, conceptos_evaluados: conceptosEvaluados,
        conceptos_vencidos: vencidos, saldo_vencido: Math.round(saldoVencido * 100) / 100,
        promedio_dias: pagosCompletos.length ? Math.round((pagosCompletos.reduce((suma, dias) => suma + dias, 0) / pagosCompletos.length) * 10) / 10 : null,
        detalle,
      };
    }).sort((a, b) => {
      const orden = { EXCELENTE: 0, REGULAR: 1, SEGUIMIENTO: 2, RIESGO_ALTO: 3, SIN_DATOS: 4 };
      if (orden[a.grupo] !== orden[b.grupo]) return orden[a.grupo] - orden[b.grupo];
      if (a.grupo === 'RIESGO_ALTO') return b.saldo_vencido - a.saldo_vencido;
      return (b.puntualidad ?? -1) - (a.puntualidad ?? -1) || a.alumno.localeCompare(b.alumno, 'es');
    });

    const unicos = (lista, id, item) => [...new Map(lista.filter((fila) => fila[id]).map((fila) => [fila[id], item(fila)])).values()];
    res.json({ data: {
      anio: anioActivo.anio, fecha_corte: hoy.toISOString().slice(0, 10), dia_vencimiento: diaVencimiento,
      resumen,
      opciones: {
        niveles: unicos(registros, 'id_nivel', (fila) => ({ id: fila.id_nivel, nombre: fila.nivel })),
        grados: unicos(registros, 'id_grado', (fila) => ({ id: fila.id_grado, nombre: fila.grado, id_nivel: fila.id_nivel })),
        aulas: unicos(registros, 'id_aula', (fila) => ({ id: fila.id_aula, nombre: fila.aula, id_grado: fila.id_grado, id_nivel: fila.id_nivel })),
      },
      registros,
    } });
  } catch (error) {
    console.error('Error reporte puntualidad:', error);
    res.status(500).json({ error: 'Error al calcular puntualidad de pagos' });
  }
};

module.exports = { reportePuntualidad };
