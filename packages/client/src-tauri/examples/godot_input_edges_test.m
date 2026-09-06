// Standalone regression test for the native event handlers. Uses the same fixed
// event sequence as the opt-in packaged fixture and never posts OS-wide events.
#include "godot_embed_probe.m"
extern void *cadre_godot_view_create(void *,void (*)(void *,int,const uint8_t *,size_t,double,double),void *);
extern void cadre_godot_view_rect(void *,double,double,double,double,bool);
extern void cadre_godot_view_destroy(void *);
extern void cadre_godot_view_cursor(void *,int);
@interface ProbeInsetWebView : WKWebView
@end
@implementation ProbeInsetWebView
- (NSEdgeInsets)safeAreaInsets { return NSEdgeInsetsMake(12,0,0,0); }
@end
@interface ProbeWindow : NSWindow
@property NSPoint probeMouseLocation;
@end
@implementation ProbeWindow
- (NSPoint)mouseLocationOutsideOfEventStream { return self.probeMouseLocation; }
@end
@interface NSView (CadreGodotProbeState)
@property BOOL gameFocused;
@property(readonly) BOOL cursorHidden;
@property(readonly) int appliedMouseMode;
- (void)setGameMouseMode:(int)mode;
@end
@interface CadreGodotView : NSView
- (void)warpMouse:(NSPoint)point;
@end
@interface ProbeGodotView : CadreGodotView
@property int warps;
@property NSPoint warpPoint;
@end
@implementation ProbeGodotView
- (void)warpMouse:(NSPoint)point { self.warps++; self.warpPoint=point; }
@end
static int shifts=0,buttons=0,failed=0;
static void observe(void *user,int kind,const uint8_t *data,size_t length,double a,double b) {
    if (kind!=0) return;
    if (length==19) {
        uint32_t code=0;memcpy(&code,data+6,4);
        if (code!=((1u<<22)|0x15)) return;
        const int locations[]={1,2,1,2},pressed[]={1,1,0,0};
        if (shifts>=4 || data[18]!=locations[shifts] || !!(data[1]&32)!=pressed[shifts]) failed++;
        shifts++;
    } else if (length==12) {
        const int indexes[]={8,8,9,9},pressed[]={1,0,1,0};
        if (buttons>=4 || data[2]!=indexes[buttons] || !!(data[1]&32)!=pressed[buttons]) failed++;
        if (buttons==0 && !(data[11]&128)) failed++;
        if (buttons==1 && (data[11]&128)) failed++;
        buttons++;
    }
}
int main(void) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        ProbeWindow *window=[[ProbeWindow alloc] initWithContentRect:NSMakeRect(0,0,200,150) styleMask:NSWindowStyleMaskTitled backing:NSBackingStoreBuffered defer:NO];
        WKWebView *webview=[[ProbeInsetWebView alloc] initWithFrame:NSMakeRect(0,0,200,120)];
        [window.contentView addSubview:webview];
        void *view=cadre_godot_view_create((__bridge void *)window,observe,NULL);
        if (!view) return 2;
        cadre_godot_view_rect(view,10,20,80,50,true);
        NSRect frame=[(__bridge NSView *)view frame];
        BOOL rectOK=NSEqualRects(frame,NSMakeRect(10,38,80,50));
        if (!rectOK) failed++;
        fprintf(stderr,"NATIVE_VIEW_RECT %s y=%.1f expected_y=38.0\n",rectOK?"PASS":"FAIL",frame.origin.y);
        NSView *surface=(__bridge NSView *)view;
        cadre_godot_view_rect(view,0,0,500,500,true);
        BOOL boundsOK=NSContainsRect(window.contentView.bounds,surface.frame);
        if (!boundsOK) failed++;
        fprintf(stderr,"NATIVE_VIEW_BOUNDS %s\n",boundsOK?"PASS":"FAIL");
        cadre_godot_view_rect(view,10,20,80,50,true);
        events(surface,1);
        surface.gameFocused=YES;
        window.probeMouseLocation=[surface convertPoint:NSMakePoint(20,20) toView:nil];
        [surface setGameMouseMode:1];
        BOOL cursorOK=surface.cursorHidden;
        window.probeMouseLocation=NSMakePoint(-10,-10);
        [surface mouseExited:nil];
        cursorOK=cursorOK && !surface.cursorHidden;
        [surface setGameMouseMode:1];
        cursorOK=cursorOK && !surface.cursorHidden;
        window.probeMouseLocation=[surface convertPoint:NSMakePoint(20,20) toView:nil];
        [surface mouseEntered:nil];
        cursorOK=cursorOK && surface.cursorHidden;
        [surface setGameMouseMode:0];
        cursorOK=cursorOK && !surface.cursorHidden;
        if (!cursorOK) failed++;
        fprintf(stderr,"NATIVE_CURSOR_BOUNDARY %s\n",cursorOK?"PASS":"FAIL");
        window.probeMouseLocation=NSMakePoint(-10,-10);
        [NSCursor.arrowCursor set];
        cadre_godot_view_cursor(view,1);
        BOOL shapeOK=NSCursor.currentCursor==NSCursor.arrowCursor;
        window.probeMouseLocation=[surface convertPoint:NSMakePoint(20,20) toView:nil];
        cadre_godot_view_cursor(view,1);
        shapeOK=shapeOK && NSCursor.currentCursor==NSCursor.IBeamCursor;
        if (!shapeOK) failed++;
        fprintf(stderr,"NATIVE_CURSOR_SHAPE_BOUNDARY %s\n",shapeOK?"PASS":"FAIL");
        ProbeGodotView *confined=[[ProbeGodotView alloc] initWithFrame:NSMakeRect(0,0,80,50)];
        [window.contentView addSubview:confined];
        confined.gameFocused=YES;
        window.probeMouseLocation=NSMakePoint(-10,-10);
        [confined setGameMouseMode:2];
        BOOL captureOK=confined.warps==1 && NSEqualPoints(confined.warpPoint,NSMakePoint(40,25));
        [confined setGameMouseMode:0];
        if (!captureOK) failed++;
        fprintf(stderr,"NATIVE_CAPTURE_ENTRY %s\n",captureOK?"PASS":"FAIL");
        BOOL confineOK=YES;
        for (int mode=3;mode<=4;mode++) {
            int before=confined.warps;
            [confined setGameMouseMode:mode];
            confineOK=confineOK && confined.warps==before+1;
            [confined mouseExited:nil];
            confineOK=confineOK && confined.warps==before+2 && !confined.cursorHidden && confined.appliedMouseMode==0;
            window.probeMouseLocation=NSMakePoint(20,20);
            [confined mouseEntered:nil];
            confineOK=confineOK && confined.appliedMouseMode==mode && confined.cursorHidden==(mode==4);
            [confined setGameMouseMode:0];
        }
        if (!confineOK) failed++;
        fprintf(stderr,"NATIVE_CONFINE_BOUNDARY %s\n",confineOK?"PASS":"FAIL");
        [confined removeFromSuperview];
        cadre_godot_view_destroy(view);
        [window orderOut:nil];
        BOOL passed=!failed && shifts==4 && buttons==4;
        fprintf(stderr,"NATIVE_INPUT_EDGES %s shifts=%d buttons=%d failed=%d\n",passed?"PASS":"FAIL",shifts,buttons,failed);
        return passed?0:1;
    }
}
