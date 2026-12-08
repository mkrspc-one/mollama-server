from typing import Callable, Optional, Tuple
import mcubes
import numpy as np
import torch
import torch.nn as nn


def marching_cubes(level, threshold):
    verts, faces = mcubes.marching_cubes(level.cpu().numpy(), threshold)
    return torch.from_numpy(verts.astype(np.float32)), torch.from_numpy(faces.astype(np.int64))


class IsosurfaceHelper(nn.Module):
    points_range: Tuple[float, float] = (0, 1)

    @property
    def grid_vertices(self):
        raise NotImplementedError


class MarchingCubeHelper(IsosurfaceHelper):
    def __init__(self, resolution: int) -> None:
        super().__init__()
        self.resolution = resolution
        self.mc_func: Callable = marching_cubes
        self._grid_vertices: Optional[torch.FloatTensor] = None

    @property
    def grid_vertices(self):
        if self._grid_vertices is None:
            x, y, z = (torch.linspace(*self.points_range, self.resolution) for _ in range(3))
            x, y, z = torch.meshgrid(x, y, z, indexing="ij")
            self._grid_vertices = torch.cat([x.reshape(-1, 1), y.reshape(-1, 1), z.reshape(-1, 1)], dim=-1).reshape(-1, 3)
        return self._grid_vertices

    def forward(self, level):
        level = -level.view(self.resolution, self.resolution, self.resolution)
        v_pos, t_pos_idx = self.mc_func(level.detach(), 0.0)
        v_pos = v_pos / (self.resolution - 1.0)
        return v_pos.to(level.device), t_pos_idx.to(level.device)
