extends Node3D
var keys = 0
var clicks = 0
var elapsed = 0.0
var audio_peak = -200.0
var audio_elapsed = 0.0
var tone = AudioStreamPlayer.new()
var checked = false
var captured = false
var shift_edges = []
var side_edges = []
var back_mask = false
func _play_test_tone():
    if OS.get_environment("CADRE_GODOT_PROBE_INPUT") == "1":
        var generator = AudioStreamGenerator.new()
        generator.mix_rate = 22050
        generator.buffer_length = 0.5
        tone.stream = generator
        tone.volume_db = -30
        add_child(tone)
        tone.play()
        var playback = tone.get_stream_playback()
        for i in range(8820):
            var sample = sin(TAU * 440 * i / 22050.0)
            playback.push_frame(Vector2(sample, sample))
func _process(delta):
    audio_peak = max(audio_peak, AudioServer.get_bus_peak_volume_left_db(0, 0))
    if tone.playing:
        audio_elapsed += delta
        if audio_elapsed > 1: tone.stop()
    $Cube.rotate_y(delta * 0.6)
    if Input.is_physical_key_pressed(KEY_RIGHT): $Cube.position.x += 2 * delta
    if Input.is_physical_key_pressed(KEY_LEFT): $Cube.position.x -= 2 * delta
    $CanvasLayer/Label.text = "Godot 4.7 — native embedded 3D\nKeyboard events: %d    Mouse clicks: %d\nArrow keys move the rotating cube" % [keys, clicks]
    elapsed += delta
    if not checked and OS.get_environment("CADRE_GODOT_PROBE_INPUT") == "1" and ((elapsed > 8 and captured and Input.mouse_mode == Input.MOUSE_MODE_VISIBLE) or elapsed > 20):
        checked = true
        var passed = keys >= 3 and clicks >= 1 and $Cube.position.x > 0.2 and not Input.is_physical_key_pressed(KEY_RIGHT) and captured and Input.mouse_mode == Input.MOUSE_MODE_VISIBLE
        print("EVIDENCE_AUDIO ", "PASS" if audio_peak > -80 and AudioServer.get_driver_name() != "Dummy" else "FAIL", " driver=", AudioServer.get_driver_name(), " peak_db=", audio_peak)
        var input_edges_ok = shift_edges == [[1, true], [2, true], [1, false], [2, false]] and side_edges == [[8, true], [8, false], [9, true], [9, false]] and back_mask
        print("EVIDENCE_INPUT_EDGES ", "PASS" if input_edges_ok else "FAIL", " shift=",shift_edges," side=",side_edges," back_mask=",back_mask)
        passed = passed and input_edges_ok
        var evidence = FileAccess.open("res://native-evidence.json", FileAccess.WRITE)
        if evidence:
            evidence.store_string(JSON.stringify({"passed": passed, "keys": keys, "clicks": clicks, "shift_edges": shift_edges, "side_edges": side_edges, "back_mask": back_mask, "right_held": Input.is_physical_key_pressed(KEY_RIGHT), "captured": captured, "mouse_mode": Input.mouse_mode}))
        print("EVIDENCE_AUTOMATED_INPUT ", "PASS" if passed else "FAIL", " keys=", keys, " clicks=", clicks, " cube_x=", $Cube.position.x, " right_held=", Input.is_physical_key_pressed(KEY_RIGHT), " captured=", captured, " mouse_mode=", Input.mouse_mode)
func _input(event):
    if event is InputEventKey and event.physical_keycode == KEY_SHIFT:
        shift_edges.append([event.location, event.pressed])
    if event is InputEventMouseButton and event.button_index in [MOUSE_BUTTON_XBUTTON1, MOUSE_BUTTON_XBUTTON2]:
        side_edges.append([event.button_index, event.pressed])
        if event.button_index == MOUSE_BUTTON_XBUTTON1 and event.pressed:
            back_mask = (event.button_mask & (1 << (MOUSE_BUTTON_XBUTTON1 - 1))) != 0
    if event is InputEventKey and event.pressed and not event.echo:
        keys += 1
        if event.physical_keycode == KEY_C:
            captured = true
            Input.mouse_mode = Input.MOUSE_MODE_CAPTURED
        print("EVIDENCE_KEY ", event.as_text(), " keys=", keys)
    if event is InputEventMouseButton and event.button_index == MOUSE_BUTTON_LEFT and event.pressed:
        clicks += 1
        if clicks == 1: _play_test_tone()
        print("EVIDENCE_CLICK ", event.position, " clicks=", clicks)
        print("EVIDENCE_POINTER_TRANSFORM viewport=",event.position," screen=",get_viewport().get_screen_transform()*event.position," final=",get_viewport().get_final_transform()*event.position," window_size=",DisplayServer.window_get_size())
