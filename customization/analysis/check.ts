import { analysisTool } from '../src/analysis-tool.ts'

// Run in the same isolation profile that the research agent actually uses.
const tool = analysisTool({ signal: new AbortController().signal, onActivity: () => {} })
const result = (await tool.execute({
  code: `
import sys, socket
from importlib.metadata import version
import h5py
import numpy as np
import pandas as pd
from PIL import Image
from pypdf import PdfReader
import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt

with open("series.csv","w") as f:
    print("id,signal", "01,3", "02,5", sep="\\n", file=f)
values = pd.read_csv("series.csv", dtype={"id":"string"})
assert list(values.id)==["01","02"] and np.mean(values.signal) == 4
with h5py.File("series.h5","w") as f:
    f["series"]=values.signal.to_numpy()
with h5py.File("series.h5","r") as f:
    assert list(f["series"])==[3,5]
plt.plot(values.signal)
plt.savefig("plot.pdf")
plt.savefig("plot.png")
assert len(PdfReader("plot.pdf").pages)==1
Image.open("plot.png").verify()
try:
    socket.socket()
except PermissionError:
    pass
else:
    raise RuntimeError("socket creation allowed")
print("CPython",sys.version.split()[0])
print(" ".join(k+"="+version(k) for k in ["pandas","numpy","h5py","matplotlib","pillow","pypdf"]))
print("CSV, HDF5, PDF, PNG and offline execution passed")
`,
})) as { ok: boolean; stdout?: string; stderr?: string; error?: string }

if (!result.ok) {
  console.error(result.error, result.stderr || '')
  process.exitCode = 1
} else console.log(result.stdout?.trim())
