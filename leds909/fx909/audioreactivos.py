# audioreactivos.py — 6 escenas audioreactivas para mediaSwitcher/scenes (2026-12-18).
#
# Basadas en efectos probados de WLED Sound Reactive y LedFx, reescritas como
# GLSL TOP de 200x100 con la plantilla de fx_builder (paleta A/B, Arlevel,
# uniforms de contexto). Mapa de la textura sobre la sala (project_uv +
# lookupTexture1): s = ancho del venue (x), t = largo (z); t = 0 son las rejas,
# las cajas caen en t ~ 0,84..1.
#
#   GRAVEDAD  (Gravimeter/Gravcenter)  sin memoria + Lag CHOP para el pico
#   CHARCOS   (Puddlepeak/Ripple Peak) sin memoria, ondas por pulso
#   ENERGIA   (LedFx Energy)           sin memoria, graves/medios/agudos
#   DESTELLO  (LedFx scan_and_flare)   sin memoria, franja + destello en bombo
#   CASCADA   (Waterfall/Freqmatrix)   feedback, historia del audio por la sala
#   CHISPAS   (Blurz/melt_and_sparkle) feedback, chispas con los agudos
#
# Uso desde TD (MCP o textport):
#   exec(open(r'C:/Users/opera/Documents/leds-909/leds909/fx909/audioreactivos.py').read()); construir()
# Reconstruye solo estas 6 (fx_builder.build_one destruye y recrea cada una).

import json

M_PATH = '/project1/mediaSwitcher'

HEAD = '''out vec4 fragColor;
#define TAU 6.28318530718
float c01(float t){ return clamp(t,0.0,1.0); }
float suave(float t){ float c=c01(t); return c*c*(3.0-2.0*c); }
float frac(float t){ return t-floor(t); }
float azar(float n){
    uint h = uint(n + 1000000.0);
    h ^= 0x9e3779b9u; h *= 0x85ebca6bu; h ^= h >> 13; h *= 0xc2b2ae35u; h ^= h >> 16;
    return float(h) / 4294967296.0;
}
'''

CTX = '''uniform vec3 uColA;
uniform vec3 uColB;
uniform float uFxTime; uniform float uPulsosS;
uniform float uBeat;
uniform float uBeatPhase;
uniform float uBpm;
uniform float uBass;
uniform float uMid;
uniform float uHigh;
uniform float uRvel;
'''

PUMP = '    col *= clamp(1.0 + uArlevel*(uBass*1.1 + uRvel*0.9 - 0.18), 0.0, 2.0);\n'


def _glsl(params, body, extra='', pump=True):
    u = ''.join('uniform float u%s;\n' % p[0].capitalize() for p in params)
    return (HEAD + u + CTX + extra +
            'void main(){\n    vec2 t = vUV.st;\n    float pulsos = uPulsosS;\n'
            '    float compases = pulsos/4.0;\n    vec3 col = vec3(0.0);\n'
            + body + (PUMP if pump else '') + '    fragColor = TDOutputSwizzle(vec4(col, 1.0));\n}\n')


# ---------------------------------------------------------------- GRAVEDAD
P_GRAV = [['modo', 'Origen (0 centro, 1 rejas)', 0.0, 0.0, 1.0],
          ['caida', 'Caida del pico (s)', 0.8, 0.1, 3.0],
          ['ancho', 'Ancho del pico', 0.04, 0.01, 0.2],
          ['grano', 'Textura', 0.3, 0.0, 1.0],
          ['fondo', 'Fondo', 0.04, 0.0, 0.4],
          ['arlevel', 'Audio React', 0.0, 0.0, 1.0]]
B_GRAV = '''    float d = (uModo > 0.5) ? c01(t.y) : c01(abs(t.y-0.5)*2.0);
    float nivel = c01(uBass*1.05);
    float pico = max(c01(uPico), nivel);
    // textura lenta por columna: el borde no es una linea recta
    float col_id = floor(t.x*24.0);
    float onda = (azar(col_id + floor(uFxTime*2.0)*31.0) - 0.5) * 0.08 * uGrano;
    float lleno = 1.0 - suave((d - nivel - onda) / 0.04 + 0.5);
    float k = lleno * mix(0.35, 1.0, d / max(nivel, 0.05));
    float p = 1.0 - c01(abs(d - pico - onda) / uAncho);
    k = max(k, p*p);
    float suelo = uFondo; float rango = 1.0 - suelo;
    col = mix(uColB, uColA, suelo + rango*c01(k)) * (suelo + rango*c01(max(k, lleno*0.6)));
'''

# ---------------------------------------------------------------- CHARCOS
P_CHAR = [['cada', 'Pulsos por onda', 1.0, 0.5, 4.0],
          ['vel', 'Velocidad', 0.6, 0.1, 2.0],
          ['ancho', 'Ancho del anillo', 0.06, 0.01, 0.3],
          ['vida', 'Vida (ondas)', 3.0, 1.0, 8.0],
          ['fondo', 'Fondo', 0.03, 0.0, 0.4],
          ['arlevel', 'Audio React', 0.0, 0.0, 1.0]]
B_CHAR = '''    float ph = pulsos / max(uCada, 0.25);
    float k = 0.0;
    for (int i = 0; i < 8; i++){
        if (float(i) >= uVida) break;
        float n = floor(ph) - float(i);
        float edad = frac(ph) + float(i);            // en ondas
        vec2 c = vec2(azar(n*1.37 + 11.0), azar(n*7.13 + 3.0));
        float r = edad * uVel * 0.35;
        float dd = abs(length(t - c) - r) / uAncho;
        float a = exp(-1.6 * edad / max(uVida, 1.0) * 2.0);
        if (dd < 1.0) k = max(k, (1.0 - dd*dd) * a);
    }
    // la onda que nace golpea mas fuerte si hay bombo
    k *= 0.7 + 0.6*c01(uBass);
    float suelo = uFondo; float rango = 1.0 - suelo;
    col = mix(uColB, uColA, c01(k)) * (suelo + rango*c01(k));
'''

# ---------------------------------------------------------------- ENERGIA
P_ENER = [['eje', 'Eje (0 largo, 1 ancho)', 0.0, 0.0, 1.0],
          ['sens', 'Sensibilidad', 1.0, 0.3, 2.5],
          ['suav', 'Borde suave', 0.08, 0.01, 0.4],
          ['fondo', 'Fondo', 0.03, 0.0, 0.4],
          ['arlevel', 'Audio React', 0.0, 0.0, 1.0]]
B_ENER = '''    float d = (uEje > 0.5) ? abs(t.x-0.5)*2.0 : abs(t.y-0.5)*2.0;
    float b = c01(pow(c01(uBass), 1.4) * uSens);
    float m = c01(pow(c01(uMid), 2.0) * uSens * 0.8);
    float h = c01(pow(c01(uHigh), 1.2) * uSens * 1.2);
    // capas desde el centro: graves (B) adentro, medios (mezcla), agudos (A) por fuera
    float eb = 1.0 - suave((d - b) / uSuav + 0.5);
    float em = 1.0 - suave((d - m) / uSuav + 0.5);
    float eh = 1.0 - c01(abs(d - h) / max(uSuav*0.7, 0.01));
    vec3 c = uColB*eb + mix(uColB, uColA, 0.5)*em*0.6 + uColA*eh;
    float e = max(eb, max(em*0.6, eh));
    float mx = max(c.r, max(c.g, c.b));
    if (mx > 1.0) c /= mx;
    col = mix(uColB*uFondo, c, c01(e));
'''

# ---------------------------------------------------------------- DESTELLO
P_DEST = [['cada', 'Pulsos por pasada', 4.0, 1.0, 16.0],
          ['ancho', 'Ancho de franja', 0.12, 0.02, 0.5],
          ['vaiven', 'Vaiven (0/1)', 1.0, 0.0, 1.0],
          ['umbral', 'Umbral de bombo', 0.45, 0.0, 1.0],
          ['fondo', 'Fondo', 0.03, 0.0, 0.4],
          ['arlevel', 'Audio React', 0.0, 0.0, 1.0]]
B_DEST = '''    float f = frac(pulsos / uCada);
    float pos = (uVaiven > 0.5) ? 1.0 - abs(f*2.0 - 1.0) : f;
    pos = pos*1.2 - 0.1;
    // destello: decae dentro del pulso, solo si el bombo supera el umbral
    float golpe = pow(1.0 - frac(pulsos), 3.0) * suave((uBass - uUmbral) / 0.15 + 0.5);
    float an = uAncho * (1.0 + 1.5*golpe);
    float dd = abs(t.y - pos) / an;
    float k = (dd < 1.0) ? 1.0 - dd*dd : 0.0;
    float sala = golpe * 0.55;
    float suelo = uFondo; float rango = 1.0 - suelo;
    col = mix(uColB, uColA, c01(k)) * (suelo + rango*c01(max(k, sala)));
'''

# ---------------------------------------------------------------- CASCADA (feedback)
P_CASC = [['vel', 'Velocidad (filas/frame)', 0.8, 0.2, 3.0],
          ['estela', 'Estela', 0.985, 0.9, 1.0],
          ['umbral', 'Umbral', 0.25, 0.0, 0.9],
          ['espejo', 'Espejo (0/1)', 1.0, 0.0, 1.0],
          ['arlevel', 'Audio React', 0.0, 0.0, 1.0]]
B_CASC = '''    vec2 px = uTD2DInfos[0].res.xy;               // 1/ancho, 1/alto
    float fila = uVel * px.y;
    if (t.y > fila*1.5){
        col = texture(sTD2DInputs[0], vec2(t.x, t.y - fila)).rgb * uEstela;
    } else {
        // fila nueva en las rejas: graves al centro, agudos a los lados
        float x = (uEspejo > 0.5) ? abs(t.x-0.5)*2.0 : t.x;
        float v = (x < 0.5) ? mix(uBass, uMid, x*2.0) : mix(uMid, uHigh, x*2.0-1.0);
        float k = c01((v - uUmbral) / max(1.0 - uUmbral, 0.05));
        k *= 1.0 + uArlevel*(uBass*1.1 + uRvel*0.9 - 0.18);
        col = mix(uColB, uColA, c01(k)) * c01(k);
    }
'''

# ---------------------------------------------------------------- CHISPAS (feedback)
P_CHIS = [['densidad', 'Densidad', 0.012, 0.001, 0.06],
          ['estela', 'Estela', 0.9, 0.7, 0.99],
          ['difusion', 'Difusion', 0.35, 0.0, 1.0],
          ['fondo', 'Fondo', 0.02, 0.0, 0.3],
          ['arlevel', 'Audio React', 0.0, 0.0, 1.0]]
B_CHIS = '''    vec2 px = uTD2DInfos[0].res.xy;
    vec3 c0 = texture(sTD2DInputs[0], t).rgb;
    vec3 vecinos = texture(sTD2DInputs[0], t + vec2(px.x,0.0)).rgb + texture(sTD2DInputs[0], t - vec2(px.x,0.0)).rgb
             + texture(sTD2DInputs[0], t + vec2(0.0,px.y)).rgb + texture(sTD2DInputs[0], t - vec2(0.0,px.y)).rgb;
    vec3 prev = mix(c0, vecinos*0.25, uDifusion);
    // la estela se tine hacia B mientras se apaga
    float lum = max(prev.r, max(prev.g, prev.b));
    prev = mix(prev, uColB*lum, 0.06) * uEstela;
    // chispas nuevas: probabilidad por texel y por frame segun los agudos
    vec2 cel = floor(t / px);
    float sem = floor(uFxTime*60.0);
    // la semilla del frame se reduce antes de mezclarla: en float32 un numero
    // grande se come las coordenadas de la celda
    float h = azar(cel.x*157.0 + cel.y*311.0 + floor(azar(sem)*65536.0)*7.0);
    float prob = uDensidad * (0.15 + 2.5*pow(c01(uHigh), 2.0)) * (1.0 + uArlevel*uBass);
    vec3 chispa = mix(uColA, mix(uColA, uColB, 0.35), azar(sem + cel.x*3.0 + cel.y*5.0));
    col = (h < prob) ? max(prev, chispa) : prev;
    col = max(col, uColB*uFondo);
'''

DEFS = [
    {'id': 'gravedad', 'name': 'Gravedad', 'colA': [1.0, 0.45, 0.05], 'colB': [0.6, 0.0, 0.25],
     'params': P_GRAV, 'glsl': _glsl(P_GRAV, B_GRAV, 'uniform float uPico;\n')},
    {'id': 'charcos', 'name': 'Charcos', 'colA': [0.05, 0.75, 1.0], 'colB': [0.1, 0.0, 0.6],
     'params': P_CHAR, 'glsl': _glsl(P_CHAR, B_CHAR)},
    {'id': 'energia', 'name': 'Energia', 'colA': [1.0, 0.85, 0.2], 'colB': [0.9, 0.05, 0.1],
     'params': P_ENER, 'glsl': _glsl(P_ENER, B_ENER)},
    {'id': 'destello', 'name': 'Destello', 'colA': [0.7, 0.9, 1.0], 'colB': [0.25, 0.0, 0.8],
     'params': P_DEST, 'glsl': _glsl(P_DEST, B_DEST)},
    {'id': 'cascada', 'name': 'Cascada', 'colA': [0.0, 1.0, 0.6], 'colB': [0.0, 0.2, 0.9],
     'params': P_CASC, 'glsl': _glsl(P_CASC, B_CASC, pump=False), 'feedback': True},
    {'id': 'chispas', 'name': 'Chispas', 'colA': [1.0, 0.9, 0.6], 'colB': [0.9, 0.2, 0.0],
     'params': P_CHIS, 'glsl': _glsl(P_CHIS, B_CHIS, pump=False), 'feedback': True},
]

# uniforms de contexto: los mismos que fx909/bind_chop_uniforms.json
EXPR = {
    'uFxTime':    "op('/project1/mediaSwitcher/fx_drive_speed')['chan1']",
    'uPulsosS':   "op('/project1/mediaSwitcher/fx_pulsos')['chan1']",
    'uBass':      "op('/project1/mediaSwitcher/ar_null')['bass']",
    'uMid':       "op('/project1/mediaSwitcher/ar_null')['mid']",
    'uHigh':      "op('/project1/mediaSwitcher/ar_null')['high']",
    'uBpm':       "op('/project1/audio_jev/beat_out_null')['bpm']",
    'uBeat':      "op('/project1/audio_jev/beat_out_null')['beatcount']",
    'uBeatPhase': "op('/project1/audio_jev/beat_out_null')['beatpos']",
    'uRvel':      "op('/project1/audio_jev/rave_out')['vel']",
}

# lugar de cada escena en la rejilla de scenes (sigue la de las fx_* existentes)
POS = {'gravedad': (150, 850), 'charcos': (325, 850), 'energia': (-400, 700),
       'destello': (-225, 700), 'cascada': (-25, 700), 'chispas': (150, 700)}


def _builder():
    ns = dict(globals())
    exec(op(M_PATH + '/fx_builder').text, ns)
    return ns['build_one']


def _bind_ctx(g):
    for i in range(32):
        n = g.par['vec%dname' % i]
        if n is None:
            break
        e = EXPR.get(n.eval())
        if e:
            g.par['vec%dvaluex' % i].expr = e


def _next_vec(g):
    for i in range(32):
        n = g.par['vec%dname' % i]
        if n is None:
            g.par.vec.val = i + 1   # agrega un bloque a la secuencia de uniforms
            g.cook(force=True)
            return i if g.par['vec%dname' % i] is not None else None
        if not n.eval():
            return i
    return None


def _extra(b, d):
    g = b.op('fx')
    # acomodo dentro del COMP: fx_glsl -> fx -> out1, apoyo en fila debajo
    b.op('fx_glsl').nodeX, b.op('fx_glsl').nodeY = -200, 0
    g.nodeX, g.nodeY = 0, 0
    b.op('out1').nodeX, b.op('out1').nodeY = 200, 0
    b.op('fx_glsl').viewer = True
    b.op('out1').viewer = True
    g.viewer = False
    if d['id'] == 'gravedad':
        s = b.create(selectCHOP, 'bajo'); s.par.chop = M_PATH + '/ar_null'; s.par.channames = 'bass'
        lg = b.create(lagCHOP, 'pico'); lg.setInputs([s])
        lg.par.lag1 = 0.0
        lg.par.lag2.expr = "parent().par.Caida"
        s.nodeX, s.nodeY = -200, -150; lg.nodeX, lg.nodeY = 0, -150
        s.viewer = True; lg.viewer = True
        i = _next_vec(g)
        if i is not None:
            g.par['vec%dname' % i].val = 'uPico'
            g.par['vec%dvaluex' % i].expr = "op('pico')['bass']"
    if d.get('feedback'):
        g.par.format = 'rgba16float'   # en 8 bits la estela nunca llega a cero
        sem = b.create(constantTOP, 'semilla')
        sem.par.outputresolution = 'custom'; sem.par.resolutionw = 200; sem.par.resolutionh = 100
        sem.par.colorr = 0; sem.par.colorg = 0; sem.par.colorb = 0; sem.par.alpha = 1
        sem.par.format = 'rgba16float'
        fb = b.create(feedbackTOP, 'previo')
        fb.setInputs([sem]); fb.par.top = 'fx'
        g.setInputs([fb])
        sem.nodeX, sem.nodeY = -400, -150; fb.nodeX, fb.nodeY = -200, -150
        sem.viewer = False; fb.viewer = False


def construir():
    M = op(M_PATH); sc = M.op('scenes')
    build_one = _builder()
    disp = M.fetch('scene_disp', {}) or {}
    hechos = []
    for d in DEFS:
        disp[sc.path + '/fx_' + d['id'] + '/out1'] = d['name']
        M.store('scene_disp', disp)
        name = build_one(sc, d)
        b = sc.op(name)
        b.nodeX, b.nodeY = POS[d['id']]
        _extra(b, d)
        _bind_ctx(b.op('fx'))
        b.op('fx').cook(force=True)
        hechos.append(name)
    try:
        ns = dict(globals()); ns['M'] = M
        exec(M.op('scenes_sync').text + '\nrebuild(M)', ns)
    except Exception as e:
        debug('audioreactivos: scenes_sync fallo: %r' % e)
    return hechos


def defs_json():
    return json.dumps({'progs': DEFS})
