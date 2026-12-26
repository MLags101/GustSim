"""Render the frames of a result video (pvbatch entry point; plain VTK, no GustSim imports).

Usage: pvbatch videoframes.py <plan.json> <frame folder>. The plan comes from jobs/video.py and
names files of the results package only: the video shows the same data as the viewer, in the same
colours, and carries the run's status labels in every frame. frames.json is written last.
"""
import json
import sys
from pathlib import Path
import numpy as np

BODY = (0.72, 0.74, 0.77)
INK = (0.16, 0.18, 0.22)
BACKGROUND = (0.95, 0.95, 0.94)


def rotate(vector, axis, angle):
    """Rodrigues' rotation of `vector` about the unit `axis`."""
    vector, axis = np.asarray(vector, float), np.asarray(axis, float)
    return vector*np.cos(angle) + np.cross(axis, vector)*np.sin(angle) + axis*(axis@vector)*(1 - np.cos(angle))


def point_average(connectivity, offsets, points):
    """Function turning per-cell values into the mean of the cells around each point."""
    size = np.diff(offsets)
    share = np.maximum(np.bincount(connectivity, minlength=points), 1)
    return lambda values: (np.bincount(connectivity, np.repeat(values, size), minlength=points)/share).astype(np.float32)


class Film:
    def __init__(self, plan, folder):
        import vtkmodules.vtkCommonDataModel  # noqa: F401
        import vtkmodules.vtkIOImage as image
        import vtkmodules.vtkIOXML as xml
        import vtkmodules.vtkRenderingAnnotation as annotation
        import vtkmodules.vtkRenderingCore as core
        import vtkmodules.vtkRenderingFreeType  # noqa: F401
        import vtkmodules.vtkRenderingOpenGL2  # noqa: F401  (registers the OpenGL backend)
        from vtkmodules.util import numpy_support
        self.core, self.xml, self.annotation, self.np = core, xml, annotation, numpy_support
        self.plan, self.folder = plan, Path(folder)
        self.window = core.vtkRenderWindow()
        self.window.SetOffScreenRendering(1)
        self.window.SetMultiSamples(0)
        self.window.SetSize(plan['width'], plan['height'])
        self.renderer = core.vtkRenderer()
        self.renderer.SetBackground(*BACKGROUND)
        self.renderer.SetUseFXAA(True)
        self.window.AddRenderer(self.renderer)
        self.grab = core.vtkWindowToImageFilter()
        self.grab.SetInput(self.window)
        self.grab.ReadFrontBufferOff()
        self.writer = image.vtkPNGWriter()
        self.writer.SetCompressionLevel(1)
        self.writer.SetInputConnection(self.grab.GetOutputPort())
        self.unit = plan['height']/720
        self.lut = None
        if plan.get('field'):
            field = plan['field']
            low, high = field['range']
            self.lut = core.vtkColorTransferFunction()
            for t, r, g, b in field['points']:
                self.lut.AddRGBPoint(low + t*(high - low), r, g, b)

    def read(self, path):
        reader = self.xml.vtkXMLPolyDataReader()
        reader.SetFileName(str(path))
        reader.Update()
        poly = reader.GetOutput()
        if not poly.GetNumberOfPoints():
            raise RuntimeError(f'{Path(path).name} holds no geometry')
        return poly

    def actor(self, poly, coloured, colour=BODY, opacity=1.0, width=None, lit=True):
        mapper = self.core.vtkPolyDataMapper()
        mapper.SetInputData(poly)
        actor = self.core.vtkActor()
        actor.SetMapper(mapper)
        name = (self.plan.get('field') or {}).get('name')
        if coloured and name and poly.GetPointData().GetArray(name) is not None:
            mapper.SetScalarModeToUsePointFieldData()
            mapper.SelectColorArray(name)
            mapper.SetLookupTable(self.lut)
            mapper.SetUseLookupTableScalarRange(True)
            mapper.InterpolateScalarsBeforeMappingOff()
            mapper.ScalarVisibilityOn()
            # Mostly ambient, so the colours stay close to the legend; slices and lines match it exactly.
            actor.GetProperty().SetAmbient(.45); actor.GetProperty().SetDiffuse(.6)
            if not lit:
                actor.GetProperty().LightingOff()
        else:
            mapper.ScalarVisibilityOff()
            actor.GetProperty().SetColor(*colour)
        actor.GetProperty().SetOpacity(opacity)
        if width:
            actor.GetProperty().SetLineWidth(width*self.unit)
        self.renderer.AddActor(actor)
        return actor

    def text(self, value, x, y, size=15, right=False, top=False, bold=False):
        actor = self.core.vtkTextActor()
        actor.SetInput(value)
        style = actor.GetTextProperty()
        style.SetFontFamilyToArial()
        style.SetFontSize(int(round(size*self.unit)))
        style.SetColor(*INK)
        style.SetBold(bold)
        style.SetJustificationToRight() if right else style.SetJustificationToLeft()
        style.SetVerticalJustificationToTop() if top else style.SetVerticalJustificationToBottom()
        self.backdrop(style)
        actor.SetPosition(x, y)
        self.renderer.AddViewProp(actor)
        return actor

    def backdrop(self, style):
        """Keeps text readable in front of streamlines."""
        style.SetBackgroundColor(*BACKGROUND)
        style.SetBackgroundOpacity(.75)

    def furniture(self):
        plan, edge = self.plan, 20*self.unit
        self.text(plan['title'], edge, plan['height'] - edge, 18, top=True, bold=True)
        self.text(plan['subtitle'], edge, plan['height'] - edge - 28*self.unit, 14, top=True)
        self.text(plan['status'], plan['width'] - edge, edge, 13, right=True)
        self.caption = self.text('', edge, edge, 15)
        if self.lut is not None:
            bar = self.annotation.vtkScalarBarActor()
            bar.SetLookupTable(self.lut)
            bar.SetNumberOfLabels(5)
            bar.SetLabelFormat('%-#.3g')
            bar.SetTitle('')
            bar.UnconstrainedFontSizeOn()
            style = bar.GetLabelTextProperty()
            style.SetFontFamilyToArial(); style.SetFontSize(int(round(13*self.unit))); style.SetColor(*INK)
            style.BoldOff(); style.ItalicOff(); style.ShadowOff()
            self.backdrop(style)
            bar.GetPositionCoordinate().SetCoordinateSystemToNormalizedViewport()
            bar.SetPosition(0.915, 0.25)
            bar.SetWidth(0.07)
            bar.SetHeight(0.5)
            self.renderer.AddViewProp(bar)

    def look(self, position, focal, up):
        camera = self.renderer.GetActiveCamera()
        camera.SetPosition(*position)
        camera.SetFocalPoint(*focal)
        camera.SetViewUp(*up)

    def fit(self):
        """Without a camera from the user, frame everything the video will show."""
        if self.plan.get('fit'):
            self.renderer.ResetCamera()
            self.renderer.GetActiveCamera().Zoom(1.25)

    def array(self, name, values):
        array = self.np.numpy_to_vtk(values, deep=True)
        array.SetName(name)
        return array

    def shoot(self, index, caption):
        self.caption.SetInput(caption)
        self.renderer.ResetCameraClippingRange()
        self.window.Render()
        self.grab.Modified()
        self.writer.SetFileName(str(self.folder/f'{index:05d}.png'))
        self.writer.Write()

    def run(self):
        plan = self.plan
        camera, count = plan['camera'], plan['frames']
        position, focal = np.asarray(camera['position'], float), np.asarray(camera['focal_point'], float)
        self.look(position, focal, camera['view_up'])
        self.furniture()
        if plan['kind'] == 'orbit':
            for item in plan['actors']:
                self.actor(self.read(item['path']), item['coloured'], item.get('colour', BODY), item.get('opacity', 1), item.get('width'), lit=not item.get('width'))
            axis = np.asarray(plan['axis'], float)
            for i in range(count):
                angle = 2*np.pi*i/count
                self.look(focal + rotate(position - focal, axis, angle), focal, rotate(camera['view_up'], axis, angle))
                self.shoot(i, plan['caption'])
        elif plan['kind'] == 'slice_sweep':
            self.actor(self.read(plan['object']), False)
            planes = [(self.actor(self.read(item['path']), True, lit=False), item['position_m']) for item in plan['items']]
            self.fit()
            for i in range(count):
                current = min(len(planes) - 1, i*len(planes)//count)
                for k, (actor, _) in enumerate(planes):
                    actor.SetVisibility(k == current)
                self.shoot(i, f"Slice {plan['axis_name']} = {planes[current][1]:.4g} m")
        else:
            poly = self.read(plan['base'])
            data = np.memmap(plan['data'], dtype='<f4', mode='r').reshape(plan['steps'], -1)
            name, times = plan['field']['name'], plan['times_s']
            if plan.get('object'):
                self.actor(self.read(plan['object']), False)
            cells = poly.GetPolys()
            smooth = point_average(self.np.vtk_to_numpy(cells.GetConnectivityArray()), self.np.vtk_to_numpy(cells.GetOffsetsArray()), poly.GetNumberOfPoints())
            poly.GetPointData().AddArray(self.array(name, smooth(data[0])))
            self.actor(poly, True, lit=bool(not plan.get('object')))
            self.fit()
            shown = 0
            for i in range(count):
                step = min(len(times) - 1, i*len(times)//count)
                if step != shown:
                    poly.GetPointData().AddArray(self.array(name, smooth(data[step])))  # replaces the last one
                    poly.Modified()
                    shown = step
                self.shoot(i, f't = {times[step]:.4g} s')
        self.window.Finalize()
        (self.folder/'frames.json').write_text(json.dumps({'frames': count}), encoding='utf-8')


def main(argv=None):
    plan, folder = (argv or sys.argv[1:])[:2]
    Film(json.loads(Path(plan).read_text(encoding='utf-8')), folder).run()


if __name__ == '__main__':
    main()
