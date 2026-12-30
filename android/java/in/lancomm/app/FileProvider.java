package in.lancomm.app;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;
import android.webkit.MimeTypeMap;
import java.io.File;
import java.io.FileNotFoundException;

/** Lets another app read one received file, by message id, when the person opens it there. */
public class FileProvider extends ContentProvider {
  static Uri uri(android.content.Context c, String id, String name) {
    return new Uri.Builder().scheme("content").authority(c.getPackageName() + ".files").appendPath(id).appendPath(name).build();
  }
  static String type(String name) {
    int dot = name.lastIndexOf('.');
    String t = dot < 0 ? null : MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substring(dot + 1).toLowerCase());
    return t == null ? "application/octet-stream" : t;
  }
  private File file(Uri u) throws FileNotFoundException {
    String path = Core.ask("filePath", u.getPathSegments().get(0));
    if (path == null) throw new FileNotFoundException();
    return new File(path);
  }
  @Override public boolean onCreate() { return true; }
  @Override public String getType(Uri u) { return type(u.getLastPathSegment()); }
  @Override public ParcelFileDescriptor openFile(Uri u, String mode) throws FileNotFoundException {
    return ParcelFileDescriptor.open(file(u), ParcelFileDescriptor.MODE_READ_ONLY);
  }
  @Override public Cursor query(Uri u, String[] cols, String s, String[] a, String o) {
    MatrixCursor c = new MatrixCursor(new String[] {OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE});
    try { c.addRow(new Object[] {u.getLastPathSegment(), file(u).length()}); } catch (FileNotFoundException e) { /* empty */ }
    return c;
  }
  @Override public Uri insert(Uri u, ContentValues v) { return null; }
  @Override public int delete(Uri u, String s, String[] a) { return 0; }
  @Override public int update(Uri u, ContentValues v, String s, String[] a) { return 0; }
}
