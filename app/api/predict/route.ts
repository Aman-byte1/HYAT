import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { calculateRegression, Reading } from '@/lib/analysis';
import { getLocalFeeds } from '@/lib/telemetry';

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    let readings: Reading[] = [];

    if (process.env.DATABASE_URL) {
      try {
        readings = await prisma.reading.findMany({
          orderBy: { timestamp: 'desc' },
          take: 100,
        });
      } catch {
        readings = [];
      }
    }

    // Fall back to local telemetry buffer if DB is empty or unconfigured
    if (readings.length === 0) {
      const localFeeds = await getLocalFeeds(100);
      if (localFeeds.length > 0) {
        readings = [...localFeeds].reverse().map((f) => {
          const curMatch = /\|I=([^,|]*),([^,|]*),([^,|]*)/.exec(f.status || '');
          return {
            id: f.entry_id,
            timestamp: f.created_at,
            voltage1: Number(f.field2 ?? f.field1) || 0,
            voltage2: Number(f.field4 ?? f.field3) || 0,
            voltage3: Number(f.field6 ?? f.field5) || 0,
            current1: curMatch && curMatch[1] !== 'na' ? Number(curMatch[1]) || 0 : 0,
            current2: curMatch && curMatch[2] !== 'na' ? Number(curMatch[2]) || 0 : 0,
            current3: curMatch && curMatch[3] !== 'na' ? Number(curMatch[3]) || 0 : 0,
            temp: f.temperature_c ?? 0,
            oilLevel: 80,
            quality: 95,
          };
        });
      }
    }

    if (readings.length === 0) {
      return NextResponse.json({ ready: false });
    }

    const latest = readings[0];

    let mlPrediction = null;
    try {
      const baseUrl = process.env.ML_SERVER_URL || 'http://localhost:5001';
      const mlRes = await fetch(`${baseUrl}/predict`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          voltage: latest.voltage1,
          temperature: latest.temp,
          oilLevel: latest.oilLevel,
          current: latest.current1,
        }),
        signal: AbortSignal.timeout(8000),
      });

      if (mlRes.ok) {
        mlPrediction = await mlRes.json();
      }
    } catch {
      // ML server unavailable, fall back to regression
    }

    const healthAnalysis = calculateRegression(readings, 'health');

    return NextResponse.json({
      ready: true,
      health: {
        current: mlPrediction ? mlPrediction.healthScore : healthAnalysis.current,
        predicted: healthAnalysis.predicted,
        direction: healthAnalysis.direction,
      },
      ml: mlPrediction
        ? {
            active: true,
            prediction: mlPrediction.prediction,
            confidence: mlPrediction.confidence,
            failureProbability: mlPrediction.failureProbability,
            riskLabel: mlPrediction.riskLabel,
            model: mlPrediction.model,
          }
        : {
            active: false,
            model: 'Regression Fallback',
          },
      samples: readings.length,
    });
  } catch {
    return NextResponse.json({ error: 'Failed to generate prediction' }, { status: 500 });
  }
}
