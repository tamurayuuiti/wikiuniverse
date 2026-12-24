"""wikiuniverse (wu): jawiki 記事グラフのコミュニティ解析 PoC ツールキット。

設計上の制約:
- 低 RAM(ストリーミングパーサ、memmap、searchsorted によるソート済み配列 join)。
- 決定性(固定シード、blake2b64 タイトルハッシュ、メタデータの記録)。
- 成果物はディスク上: parquet / npy / 生 int32 バイナリのエッジリスト。
"""
import os

# NumPy の行列計算(OpenBLAS)は、読み込んだ時点でスレッドごとの作業領域を確保する
# (16 スレッドの PC で、1 プロセスあたり約 480 MB)。ここの処理はプロセスで並列にするので
# 1 スレッドで足り、並列数倍の無駄な確保を避ける。NumPy を読み込む前に設定する。
os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")

__version__ = "0.1.0"
